// 5. Split byte ranges evenly into 1, 2, 4, 6, 8 chunks
for (const parts of [1, 2, 4, 6, 8]) {
  const ranges = splitByteRanges(1000, parts);
  assert.equal(ranges.length, parts);
  assert.equal(ranges[0].start, 0);
  assert.equal(ranges[ranges.length - 1].end, 999);
  let covered = 0;
  for (let i = 0; i < ranges.length; i++) {
    if (i > 0) assert.equal(ranges[i].start, ranges[i - 1].end + 1);
    covered += ranges[i].end - ranges[i].start + 1;
  }
  assert.equal(covered, 1000);
}
