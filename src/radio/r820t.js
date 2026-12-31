/* oxlint-disable typescript/await-thenable -- Legacy JSDoc omits Promise wrappers on async USB functions. */
// Copyright 2013 Google Inc. All rights reserved.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import RtlCom from './rtlcom.js';

var CMD = RtlCom.CMD;

var I2C_ADDR = { R820T: 0x34, R828D: 0x74 };

var BAND = { HF: 1, VHF: 2, UHF: 3 };

/**
 * Operations on the Rafael Micro R820T/R828D tuner chips.
 * @param {RtlCom} com The RTL communications object.
 * @param {number} xtalFreq The frequency of the oscillator crystal.
 * @param {{chip?: 'R820T' | 'R828D', blogV4?: boolean}=} opt_variant The tuner chip and
 *     whether the board is an RTL-SDR Blog V4 (R828D with switched HF/VHF/UHF inputs).
 * @class
 */
export default function R820T(com, xtalFreq, opt_variant) {
  var chip = opt_variant?.chip ?? 'R820T';
  var blogV4 = chip === 'R828D' && opt_variant?.blogV4 === true;
  var i2cAddr = I2C_ADDR[chip];
  var vcoPowerRef = chip === 'R828D' ? 1 : 2;

  /**
   * The currently selected RF input: a BAND on the Blog V4, a register 0x05 value on
   * other R828D boards, or null before the first tune.
   */
  var input = null;

  /**
   * Initial values for registers 0x05-0x1f.
   */
  var REGISTERS = [
    0x83, 0x32, 0x75, 0xc0, 0x40, 0xd6, 0x6c, 0xf5, 0x63, 0x75, 0x68, 0x6c, 0x83, 0x80, 0x00, 0x0f,
    0x00, 0xc0, 0x30, 0x48, 0xcc, 0x60, 0x00, 0x54, 0xae, 0x4a, 0xc0,
  ];

  /**
   * Configurations for the multiplexer in different frequency bands.
   */
  var MUX_CFGS = [
    [0, 0x08, 0x02, 0xdf],
    [50, 0x08, 0x02, 0xbe],
    [55, 0x08, 0x02, 0x8b],
    [60, 0x08, 0x02, 0x7b],
    [65, 0x08, 0x02, 0x69],
    [70, 0x08, 0x02, 0x58],
    [75, 0x00, 0x02, 0x44],
    [90, 0x00, 0x02, 0x34],
    [110, 0x00, 0x02, 0x24],
    [140, 0x00, 0x02, 0x14],
    [180, 0x00, 0x02, 0x13],
    [250, 0x00, 0x02, 0x11],
    [280, 0x00, 0x02, 0x00],
    [310, 0x00, 0x41, 0x00],
    [588, 0x00, 0x40, 0x00],
  ];

  /**
   * A bit mask to reverse the bits in a byte.
   */
  var BIT_REVS = [0x0, 0x8, 0x4, 0xc, 0x2, 0xa, 0x6, 0xe, 0x1, 0x9, 0x5, 0xd, 0x3, 0xb, 0x7, 0xf];

  /**
   * Whether the PLL in the tuner is locked.
   */
  var hasPllLock = false;

  /**
   * Shadow registers 0x05-0x1f, for setting values using masks.
   */
  var shadowRegs;

  /**
   * Initializes the tuner.
   */
  async function init() {
    await initRegisters(REGISTERS);
    await initElectronics();
  }

  /**
   * Sets the tuner's frequency.
   * @param {number} freq The LO frequency to tune to (RF plus IF).
   * @param {number} rfFreq The RF frequency being received, used for input selection.
   * @returns {number} The actual tuned frequency.
   */
  async function setFrequency(freq, rfFreq) {
    await setMux(freq);
    const actual = await setPll(freq);
    if (!hasPllLock || !Number.isFinite(actual))
      throw new Error('PLL failed to lock. Reconnect and select a channel.');
    if (blogV4) {
      await selectBlogV4Input(rfFreq);
    } else if (chip === 'R828D') {
      var airCable1In = rfFreq > 345000000 ? 0x00 : 0x60;
      if (airCable1In !== input) {
        input = airCable1In;
        await writeRegMask(0x05, airCable1In, 0x60);
      }
    }
    return actual;
  }

  /**
   * Applies the RTL-SDR Blog V4 notch filter and HF/VHF/UHF input switching.
   * Mirrors r82xx_set_freq in the rtlsdrblog/rtl-sdr-blog driver.
   * @param {number} rfFreq The RF frequency being received.
   */
  async function selectBlogV4Input(rfFreq) {
    var mhz = rfFreq / 1000000;
    var inNotchBand = mhz <= 2.2 || (mhz >= 85 && mhz <= 112) || (mhz >= 172 && mhz <= 242);
    await writeRegMask(0x17, inNotchBand ? 0x00 : 0x08, 0x08);
    var band = mhz <= 28.8 ? BAND.HF : mhz < 250 ? BAND.VHF : BAND.UHF;
    if (band === BAND.HF) {
      await writeEach([
        [0x1a, 0x40, 0xc3],
        [0x1b, 0x00, 0xff],
      ]);
    }
    if (band === input) return;
    input = band;
    await writeRegMask(0x06, band === BAND.HF ? 0x08 : 0x00, 0x08);
    await com.gpio.setBit(5, band !== BAND.HF);
    await writeRegMask(0x05, band === BAND.VHF ? 0x40 : 0x00, 0x40);
    await writeRegMask(0x05, band === BAND.UHF ? 0x00 : 0x20, 0x20);
  }

  /**
   * Stops the tuner.
   */
  async function close() {
    await writeEach([
      [0x06, 0xb1, 0xff],
      [0x05, 0xb3, 0xff],
      [0x07, 0x3a, 0xff],
      [0x08, 0x40, 0xff],
      [0x09, 0xc0, 0xff],
      [0x0a, 0x36, 0xff],
      [0x0c, 0x35, 0xff],
      [0x0f, 0x68, 0xff],
      [0x11, 0x03, 0xff],
      [0x17, 0xf4, 0xff],
      [0x19, 0x0c, 0xff],
    ]);
  }

  /**
   * Initializes all the components of the tuner.
   */
  async function initElectronics() {
    await writeEach([
      [0x0c, 0x00, 0x0f],
      [0x13, 49, 0x3f],
      [0x1d, 0x00, 0x38],
    ]);
    var filterCap = await calibrateFilter(true);
    await writeEach([
      [0x0a, 0x10 | filterCap, 0x1f],
      [0x0b, 0x6b, 0xef],
      [0x07, 0x00, 0x80],
      [0x06, 0x10, 0x30],
      [0x1e, 0x40, 0x60],
      [0x05, 0x00, 0x80],
      [0x1f, 0x00, 0x80],
      [0x0f, 0x00, 0x80],
      [0x19, 0x60, 0x60],
      [0x1d, 0xe5, 0xc7],
      [0x1c, 0x24, 0xf8],
      [0x0d, 0x53, 0xff],
      [0x0e, 0x75, 0xff],
      [0x05, 0x00, 0x60],
      [0x06, 0x00, 0x08],
      [0x11, 0x38, 0x08],
      [0x17, 0x30, 0x30],
      [0x0a, 0x40, 0x60],
      [0x1d, 0x00, 0x38],
      [0x1c, 0x00, 0x04],
      [0x06, 0x00, 0x40],
      [0x1a, 0x30, 0x30],
      [0x1d, 0x18, 0x38],
      [0x1c, 0x24, 0x04],
      [0x1e, 0x0d, 0x1f],
      [0x1a, 0x20, 0x30],
    ]);
  }

  /**
   * Sets the tuner to automatic gain.
   */
  async function setAutoGain() {
    await writeEach([
      [0x05, 0x00, 0x10],
      [0x07, 0x10, 0x10],
      [0x0c, 0x0b, 0x9f],
    ]);
  }

  /**
   * Empirical gain steps (in tenths of a dB) from librtlsdr's tuner_r82xx.c.
   */
  var LNA_GAIN_STEPS = [0, 9, 13, 40, 38, 13, 31, 22, 26, 31, 26, 14, 19, 5, 35, 13];
  var MIXER_GAIN_STEPS = [0, 5, 10, 10, 19, 9, 10, 25, 17, 10, 8, 16, 13, 6, 3, -8];

  /**
   * Sets the tuner's manual gain.
   * @param {number} gain The tuner's gain, in dB.
   */
  async function setManualGain(gain) {
    var target = Math.round(gain * 10);
    var totalGain = 0;
    var lnaIndex = 0;
    var mixIndex = 0;
    for (var i = 0; i < 15; ++i) {
      if (totalGain >= target) break;
      totalGain += LNA_GAIN_STEPS[++lnaIndex];
      if (totalGain >= target || i === 14) break;
      totalGain += MIXER_GAIN_STEPS[++mixIndex];
    }
    await writeEach([
      [0x05, 0x10, 0x10],
      [0x07, 0x00, 0x10],
      [0x0c, 0x08, 0x9f],
      [0x05, lnaIndex, 0x0f],
      [0x07, mixIndex, 0x0f],
    ]);
  }

  /**
   * Calibrates the filters.
   * @param {boolean} firstTry Whether this is the first try to calibrate.
   */
  async function calibrateFilter(firstTry) {
    await writeEach([
      [0x0b, 0x6b, 0x60],
      [0x0f, 0x04, 0x04],
      [0x10, 0x00, 0x03],
    ]);
    await setPll(56000000);
    if (!hasPllLock) {
      throw new Error('PLL not locked -- cannot tune to the selected frequency.');
    }
    await writeEach([
      [0x0b, 0x10, 0x10],
      [0x0b, 0x00, 0x10],
      [0x0f, 0x00, 0x04],
    ]);
    var data = await readRegBuffer(0x00, 5);
    var arr = new Uint8Array(data);
    var filterCap = arr[4] & 0x0f;
    if (filterCap == 0x0f) {
      filterCap = 0;
    }
    if (filterCap != 0 && firstTry) {
      return await calibrateFilter(false);
    } else {
      return filterCap;
    }
  }

  /**
   * Sets the multiplexer's frequency.
   * @param {number} freq The frequency to set.
   */
  async function setMux(freq) {
    var freqMhz = freq / 1000000;
    for (var i = 0; i < MUX_CFGS.length - 1; ++i) {
      if (freqMhz < MUX_CFGS[i + 1][0]) {
        break;
      }
    }
    var cfg = MUX_CFGS[i];
    await writeEach([
      [0x17, cfg[1], 0x08],
      [0x1a, cfg[2], 0xc3],
      [0x1b, cfg[3], 0xff],
      [0x10, 0x00, 0x0b],
      [0x08, 0x00, 0x3f],
      [0x09, 0x00, 0x3f],
    ]);
  }

  /**
   * Sets the PLL's frequency.
   * @param {number} freq The frequency to set.
   */
  async function setPll(freq) {
    var pllRef = Math.floor(xtalFreq);
    await writeEach([
      [0x10, 0x00, 0x10],
      [0x1a, 0x00, 0x0c],
      blogV4 ? [0x12, 0x06, 0xff] : [0x12, 0x80, 0xe0],
    ]);
    var divNum = Math.min(6, Math.floor(Math.log(1770000000 / freq) / Math.LN2));
    var mixDiv = 1 << (divNum + 1);
    var data = await readRegBuffer(0x00, 5);
    var arr = new Uint8Array(data);
    var vcoFineTune = (arr[4] & 0x30) >> 4;
    if (vcoFineTune > vcoPowerRef) {
      --divNum;
    } else if (vcoFineTune < vcoPowerRef) {
      ++divNum;
    }
    await writeRegMask(0x10, divNum << 5, 0xe0);
    var vcoFreq = freq * mixDiv;
    var nint = Math.floor(vcoFreq / (2 * pllRef));
    var vcoFra = vcoFreq % (2 * pllRef);
    if (nint > 128 / vcoPowerRef - 1) {
      hasPllLock = false;
      return;
    }
    var ni = Math.floor((nint - 13) / 4);
    var si = (nint - 13) % 4;
    await writeEach([
      [0x14, ni + (si << 6), 0xff],
      [0x12, vcoFra == 0 ? 0x08 : 0x00, 0x08],
    ]);
    var sdm = Math.min(65535, Math.floor((32768 * vcoFra) / pllRef));
    await writeEach([
      [0x16, sdm >> 8, 0xff],
      [0x15, sdm & 0xff, 0xff],
    ]);
    await getPllLock(true);
    await writeRegMask(0x1a, 0x08, 0x08);
    var actualFreq = (2 * pllRef * (nint + sdm / 65536)) / mixDiv;
    return actualFreq;
  }

  /**
   * Checks whether the PLL has achieved lock.
   * @param {boolean} firstTry Whether this is the first try to achieve lock.
   */
  async function getPllLock(firstTry) {
    var data = await readRegBuffer(0x00, 3);
    var arr = new Uint8Array(data);
    if (arr[2] & 0x40) {
      hasPllLock = true;
      return;
    }
    if (firstTry) {
      if (blogV4) {
        // Preserve bit 3 (PW_SDM / integer-N flag) set during setPll.
        await writeRegMask(0x12, 0x06, 0xf7);
      } else {
        await writeRegMask(0x12, 0x60, 0xe0);
      }
      return await getPllLock(false);
    } else {
      hasPllLock = false;
      return;
    }
  }

  /**
   * Sets the initial values of the 0x05-0x1f registers.
   * @param {Array.<number>} regs The values for the registers.
   */
  async function initRegisters(regs) {
    shadowRegs = new Uint8Array(regs);
    var cmds = [];
    for (var i = 0; i < regs.length; ++i) {
      cmds.push([CMD.I2CREG, i2cAddr, i + 5, regs[i]]);
    }
    await com.writeEach(cmds);
  }

  /**
   * Reads a series of registers into a buffer.
   * @param {number} addr The first register's address to read.
   * @param {number} length The number of registers to read.
   * @returns {ArrayBuffer} An ArrayBuffer with the data.
   */
  async function readRegBuffer(addr, length) {
    var data = await com.i2c.readRegBuffer(i2cAddr, addr, length);
    var buf = new Uint8Array(data);
    for (var i = 0; i < buf.length; ++i) {
      var b = buf[i];
      buf[i] = (BIT_REVS[b & 0xf] << 4) | BIT_REVS[b >> 4];
    }
    return buf.buffer;
  }

  /**
   * Writes a masked value into a register.
   * @param {number} addr The address of the register to write into.
   * @param {number} value The value to write.
   * @param {number} mask A mask that specifies which bits to write.
   */
  async function writeRegMask(addr, value, mask) {
    var rc = shadowRegs[addr - 5];
    var val = (rc & ~mask) | (value & mask);
    shadowRegs[addr - 5] = val;
    await com.i2c.writeRegister(i2cAddr, addr, val);
  }

  /**
   * Perform the write operations given in the array.
   * @param {Array.<Array.<number>>} array The operations.
   */
  async function writeEach(array) {
    for (var index = 0; index < array.length; index++) {
      var line = array[index];
      await writeRegMask(line[0], line[1], line[2]);
    }
  }

  return {
    init: init,
    setFrequency: setFrequency,
    setAutoGain: setAutoGain,
    setManualGain: setManualGain,
    close: close,
  };
}

/**
 * Probes the I2C bus for an R820T-family tuner.
 * @param {RtlCom} com The RTL communications object.
 * @returns {'R820T' | 'R828D' | null} The detected chip, or null if none answered.
 */
R820T.probe = async function (com) {
  for (var chip of ['R820T', 'R828D']) {
    // An absent I2C address makes the dongle stall the control transfer.
    var id = await com.i2c.readRegister(I2C_ADDR[chip], 0).catch(() => null);
    if (id == 0x69) return chip;
  }
  return null;
};
