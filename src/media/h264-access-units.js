// A PES may carry several H.264 pictures. Split on Access Unit Delimiters
// (NAL type 9) so each picture can be decoded with its own timestamp.
export function splitH264AccessUnits(data) {
  const boundaries = [];
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    const prefix = data[i + 2] === 1 ? 3 : data[i + 2] === 0 && data[i + 3] === 1 ? 4 : 0;
    if (!prefix) continue;
    if ((data[i + prefix] & 31) === 9) boundaries.push(i);
    i += prefix - 1;
  }
  if (boundaries.length < 2) return [data];
  // Preserve any headers preceding the first AUD.
  boundaries[0] = 0;
  return boundaries.map((start, index) =>
    data.subarray(start, boundaries[index + 1] ?? data.length),
  );
}
