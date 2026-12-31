import test from 'node:test';
import assert from 'node:assert/strict';
import RTL2832U from '../src/radio/rtl2823u.js';

const I2C_INDEX = 0x600;
const SYS_INDEX = 0x200;
const GPO = 0x3001;
const GPOE = 0x3003;

// Fakes the RTL2832U control endpoint with one R82xx tuner answering at `tunerAddr`.
function fakeDongle({ tunerAddr, manufacturerName, productName, pllLockOnAttempt = 1 }) {
  const regs = new Map();
  const tunerRegs = new Map();
  const tunerAddrsTouched = new Set();
  const order = [];
  let pllReads = 0;
  // Raw (bit-reversed on the wire) status: PLL locked (0x02) or unlocked (0x00), VCO fine tune = 1.
  const lockedStatus = [0x69, 0x00, 0x02, 0x00, 0x08];
  const unlockedStatus = [0x69, 0x00, 0x00, 0x00, 0x08];
  return {
    manufacturerName,
    productName,
    tunerRegs,
    tunerAddrsTouched,
    order,
    sysReg: (reg) => regs.get(`${SYS_INDEX}:${reg}`) ?? 0,
    claimInterface: async () => {
      order.push('claim');
    },
    releaseInterface: async () => {
      order.push('release');
    },
    controlTransfer: async (ti) => {
      order.push('control');
      const block = ti.index & ~0x10;
      if (block === I2C_INDEX) {
        if (ti.value !== tunerAddr) throw new Error('USB control OUT: stall');
        tunerAddrsTouched.add(ti.value);
        if (ti.direction === 'out') {
          const [reg, value] = new Uint8Array(ti.data);
          if (value !== undefined) tunerRegs.set(reg, value);
          return;
        }
        // 3-byte reads are PLL lock checks (getPllLock); 5-byte reads are VCO/filter calibration.
        const isPllCheck = ti.length === 8 && tunerRegs.has(0x16);
        const locked = !isPllCheck || ++pllReads >= pllLockOnAttempt;
        const status = locked ? lockedStatus : unlockedStatus;
        return new Uint8Array(status.concat([0, 0, 0])).buffer.slice(0, ti.length);
      }
      const key = `${block}:${ti.value}`;
      if (ti.direction === 'out') {
        regs.set(key, new Uint8Array(ti.data)[0]);
        return;
      }
      return new Uint8Array([regs.get(key) ?? 0, 0, 0, 0, 0, 0, 0, 0]).buffer;
    },
  };
}

const UHF_CHANNEL_27 = 557142857;

test('RTL-SDR Blog V4: R828D at 0x74 tunes UHF via the Air-In path', async () => {
  const dongle = fakeDongle({
    tunerAddr: 0x74,
    manufacturerName: 'RTLSDRBlog',
    productName: 'Blog V4',
  });
  const rtl = new RTL2832U(dongle, 0, null);
  await rtl.open();
  const actual = await rtl.setCenterFrequency(UHF_CHANNEL_27);

  assert.ok(Math.abs(actual - UHF_CHANNEL_27) < 1000, `tuned to ${actual}`);
  assert.deepEqual([...dongle.tunerAddrsTouched], [0x74]);
  assert.equal(dongle.tunerRegs.get(0x05) & 0x60, 0x00, 'Air-In selected, Cable1 off');
  assert.equal(dongle.tunerRegs.get(0x06) & 0x08, 0x00, 'Cable2 (HF) off');
  assert.equal(dongle.tunerRegs.get(0x17) & 0x08, 0x08, 'notch filters on outside FM/DAB');
  assert.equal(dongle.sysReg(GPOE) & 0x20, 0x20, 'GPIO5 is an output');
  assert.equal(dongle.sysReg(GPO) & 0x20, 0x20, 'GPIO5 high bypasses the HF upconverter');
});

test('R820T dongles keep using 0x34 and never touch GPIO5', async () => {
  const dongle = fakeDongle({
    tunerAddr: 0x34,
    manufacturerName: 'Realtek',
    productName: 'RTL2838UHIDIR',
  });
  const rtl = new RTL2832U(dongle, 0, null);
  await rtl.open();
  const actual = await rtl.setCenterFrequency(UHF_CHANNEL_27);

  assert.ok(Math.abs(actual - UHF_CHANNEL_27) < 1000, `tuned to ${actual}`);
  assert.deepEqual([...dongle.tunerAddrsTouched], [0x34]);
  assert.equal(dongle.sysReg(GPOE) & 0x20, 0);
});

test('dongles with no R82xx tuner are rejected', async () => {
  const dongle = fakeDongle({ tunerAddr: 0x10 });
  await assert.rejects(new RTL2832U(dongle, 0, null).open(), /unsupported tuner chip/);
});

test('open claims USB interface before any control transfers', async () => {
  const dongle = fakeDongle({
    tunerAddr: 0x34,
    manufacturerName: 'Realtek',
    productName: 'RTL2838UHIDIR',
  });
  await new RTL2832U(dongle, 0, null).open();
  assert.equal(dongle.order[0], 'claim');
});

test('non-Blog-V4 R828D dongles use the 16 MHz tuner crystal and Air-In on UHF', async () => {
  const dongle = fakeDongle({
    tunerAddr: 0x74,
    manufacturerName: 'Astrometa',
    productName: 'DVB-T2',
  });
  const rtl = new RTL2832U(dongle, 0, null);
  await rtl.open();
  const actual = await rtl.setCenterFrequency(UHF_CHANNEL_27);

  assert.ok(Math.abs(actual - UHF_CHANNEL_27) < 1000, `tuned to ${actual}`);
  assert.equal(dongle.tunerRegs.get(0x05) & 0x60, 0x00, 'Air-In selected on UHF');
  assert.equal(dongle.sysReg(GPOE) & 0x20, 0, 'GPIO5 untouched on non-V4 R828D');
});

test('Blog V4 PLL retry preserves the PW_SDM bit on integer-N frequencies', async () => {
  const dongle = fakeDongle({
    tunerAddr: 0x74,
    manufacturerName: 'RTLSDRBlog',
    productName: 'Blog V4',
    pllLockOnAttempt: 3, // calibration locks on 1, first tune retries on 2 -> locks on 3
  });
  const rtl = new RTL2832U(dongle, 0, null);
  await rtl.open();
  // Choose RF so LO = RF + 3.57 MHz = 576 MHz -> VCO = 4 * 576 MHz = 40 * (2 * 28.8 MHz), vcoFra === 0.
  await rtl.setCenterFrequency(576000000 - 3570000);
  assert.equal(dongle.tunerRegs.get(0x12) & 0x08, 0x08, 'PW_SDM bit preserved after retry');
});

test('manual gain maps to librtlsdr LNA and mixer indices without wrapping at max gain', async () => {
  const dongle = fakeDongle({
    tunerAddr: 0x34,
    manufacturerName: 'Realtek',
    productName: 'RTL2838UHIDIR',
  });
  const rtl = new RTL2832U(dongle, 0, null);
  await rtl.open();

  await rtl.setGain(0);
  assert.equal(dongle.tunerRegs.get(0x05) & 0x0f, 0);
  assert.equal(dongle.tunerRegs.get(0x07) & 0x0f, 0);

  await rtl.setGain(0.9);
  assert.equal(dongle.tunerRegs.get(0x05) & 0x0f, 1);
  assert.equal(dongle.tunerRegs.get(0x07) & 0x0f, 0);

  await rtl.setGain(29.7);
  assert.equal(dongle.tunerRegs.get(0x05) & 0x0f, 8);
  assert.equal(dongle.tunerRegs.get(0x07) & 0x0f, 8);

  await rtl.setGain(49.6);
  assert.equal(dongle.tunerRegs.get(0x05) & 0x0f, 15);
  assert.equal(dongle.tunerRegs.get(0x07) & 0x0f, 14);

  // Above 49.6 dB must stay at max gain (mixIndex 14) rather than stepping into -0.8 dB index 15.
  await rtl.setGain(55);
  assert.equal(dongle.tunerRegs.get(0x05) & 0x0f, 15);
  assert.equal(dongle.tunerRegs.get(0x07) & 0x0f, 14);
});
