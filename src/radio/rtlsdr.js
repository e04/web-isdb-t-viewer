/* oxlint-disable react/no-this-in-sfc -- USB driver constructors are not React components. */
// Copyright 2018 Sandeep Mistry All rights reserved.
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

import usb from './web-usb.js';
import RTL2832U from './rtl2823u.js';

// Known RTL2832U USB VID/PID pairs from librtlsdr.
export const FILTERS = [
  { vendorId: 0x0bda, productId: 0x2832 }, // Generic RTL2832U
  { vendorId: 0x0bda, productId: 0x2838 }, // Generic RTL2832U OEM (Blog V3/V4, Nooelec, etc.)
  { vendorId: 0x0ccd, productId: 0x00a9 }, // Terratec Cinergy T Stick Black (rev 1)
  { vendorId: 0x0ccd, productId: 0x00b3 }, // Terratec NOXON DAB/DAB+ USB dongle (rev 1)
  { vendorId: 0x0ccd, productId: 0x00b4 }, // Terratec Deutschlandradio DAB Stick
  { vendorId: 0x0ccd, productId: 0x00b5 }, // Terratec NOXON DAB Stick - Radio Energy
  { vendorId: 0x0ccd, productId: 0x00b7 }, // Terratec Media Broadcast DAB Stick
  { vendorId: 0x0ccd, productId: 0x00b8 }, // Terratec BR DAB Stick
  { vendorId: 0x0ccd, productId: 0x00b9 }, // Terratec WDR DAB Stick
  { vendorId: 0x0ccd, productId: 0x00c0 }, // Terratec MuellerVerlag DAB Stick
  { vendorId: 0x0ccd, productId: 0x00c6 }, // Terratec Fraunhofer DAB Stick
  { vendorId: 0x0ccd, productId: 0x00d3 }, // Terratec Cinergy T Stick RC (Rev.3)
  { vendorId: 0x0ccd, productId: 0x00d7 }, // Terratec T Stick PLUS
  { vendorId: 0x0ccd, productId: 0x00e0 }, // Terratec NOXON DAB/DAB+ USB dongle (rev 2)
  { vendorId: 0x1554, productId: 0x5020 }, // PixelView PV-DT235U(RN)
  { vendorId: 0x15f4, productId: 0x0131 }, // Astrometa DVB-T/DVB-T2
  { vendorId: 0x15f4, productId: 0x0133 }, // HanfTek DAB+FM+DVB-T
  { vendorId: 0x185b, productId: 0x0620 }, // Compro Videomate U620F
  { vendorId: 0x185b, productId: 0x0650 }, // Compro Videomate U650F
  { vendorId: 0x185b, productId: 0x0680 }, // Compro Videomate U680F
  { vendorId: 0x1b80, productId: 0xd393 }, // GIGABYTE GT-U7300
  { vendorId: 0x1b80, productId: 0xd394 }, // DIKOM USB-DVBT HD
  { vendorId: 0x1b80, productId: 0xd395 }, // Peak 102569AGPK
  { vendorId: 0x1b80, productId: 0xd397 }, // KWorld KW-UB450-T USB DVB-T Pico TV
  { vendorId: 0x1b80, productId: 0xd398 }, // Zaapa ZT-MINDVBZP
  { vendorId: 0x1b80, productId: 0xd39d }, // SVEON STV20 DVB-T USB & FM
  { vendorId: 0x1b80, productId: 0xd3a4 }, // Twintech UT-40
  { vendorId: 0x1b80, productId: 0xd3a8 }, // ASUS U3100MINI_PLUS_V2
  { vendorId: 0x1b80, productId: 0xd3af }, // SVEON STV27 DVB-T USB & FM
  { vendorId: 0x1b80, productId: 0xd3b0 }, // SVEON STV21 DVB-T USB & FM
  { vendorId: 0x1d19, productId: 0x1101 }, // Dexatek DK DVB-T Dongle (Logilink VG0002A)
  { vendorId: 0x1d19, productId: 0x1102 }, // Dexatek DK DVB-T Dongle (MSI DigiVox mini II V3.0)
  { vendorId: 0x1d19, productId: 0x1103 }, // Dexatek Technology Ltd. DK 5217 DVB-T Dongle
  { vendorId: 0x1d19, productId: 0x1104 }, // MSI DigiVox Micro HD
  { vendorId: 0x1f4d, productId: 0xa803 }, // Sweex DVB-T USB
  { vendorId: 0x1f4d, productId: 0xb803 }, // GTek T803
  { vendorId: 0x1f4d, productId: 0xc803 }, // Lifeview LV5TDeluxe
  { vendorId: 0x1f4d, productId: 0xd286 }, // MyGica TD312
  { vendorId: 0x1f4d, productId: 0xd803 }, // PROlectrix DV107669
  { vendorId: 0x0413, productId: 0x6680 }, // DigitalNow Quad DVB-T PCI-E card
  { vendorId: 0x0413, productId: 0x6f0f }, // Leadtek WinFast DTV Dongle mini D
  { vendorId: 0x0458, productId: 0x707f }, // Genius TVGo DVB-T03 USB dongle (Ver. B)
  { vendorId: 0x1209, productId: 0x2832 }, // Generic RTL2832U (pid.codes)
];

export default function RtlSdr(usbDevice) {
  this._usbDevice = usbDevice;
  this._rtl2832u = null;
}

RtlSdr.prototype.open = async function (options = {}) {
  await this._usbDevice.open();
  await this._usbDevice.selectConfiguration(1);

  this._rtl2832u = new RTL2832U(this._usbDevice, options.ppm ?? 0, options.gain ?? null);

  try {
    await this._rtl2832u.open();
  } catch (error) {
    await this._usbDevice.close().catch(() => {});
    this._rtl2832u = null;
    throw error;
  }
};

RtlSdr.prototype.setSampleRate = async function (sampleRate) {
  return await this._rtl2832u.setSampleRate(sampleRate);
};

RtlSdr.prototype.setCenterFrequency = async function (centerFrequency) {
  return await this._rtl2832u.setCenterFrequency(centerFrequency);
};

RtlSdr.prototype.resetBuffer = async function () {
  await this._rtl2832u.resetBuffer();
};

RtlSdr.prototype.readSamples = async function (length) {
  return await this._rtl2832u.readSamples(length);
};

RtlSdr.prototype.close = async function () {
  try {
    if (this._rtl2832u) await this._rtl2832u.close();
  } finally {
    this._rtl2832u = null;
    await this._usbDevice.close();
  }
};

RtlSdr.requestDevice = async function () {
  let usbDevice = await usb.requestDevice(FILTERS);

  return new RtlSdr(usbDevice);
};

RtlSdr.getDevices = async function () {
  let usbDevices = await usb.getDevices(FILTERS);

  const sdrs = [];

  usbDevices.forEach((usbDevice) => {
    sdrs.push(new RtlSdr(usbDevice));
  });

  return sdrs;
};

RtlSdr.prototype.setGain = async function (gain) {
  await this._rtl2832u.setGain(gain);
};
// Best-effort tuner power-down before closing USB (which also cancels pending bulk transfers).
RtlSdr.prototype.abort = async function () {
  const rtl2832u = this._rtl2832u;
  this._rtl2832u = null;
  if (rtl2832u) {
    let timer;
    try {
      await Promise.race([
        rtl2832u.close().catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 200);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  await this._usbDevice.close();
};
