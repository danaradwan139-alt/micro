/* Phase 1 in-browser tests. */
(function () {
  const results = document.getElementById('results');
  function run(name, fn) {
    try {
      fn();
      results.textContent += 'PASS ' + name + '\n';
    } catch (error) {
      results.textContent += 'FAIL ' + name + ': ' + error.message + '\n';
    }
  }

  run('parser comments and labels', function () {
    const parser = new AssemblyParser();
    const parsed = parser.parse('ADDI R1, R0, #8 // comment\nLOOP:\nL.D F0, 0(R1); note\nBNE R1,R2,LOOP');
    if (parsed.instructions.length !== 3) throw new Error('wrong instruction count');
    if (parsed.labels.LOOP !== 1) throw new Error('wrong label PC');
    if (parsed.instructions[2].target !== 1) throw new Error('branch target not resolved');
  });

  run('parser clear parse error', function () {
    try {
      new AssemblyParser().parse('BADOP R1');
      throw new Error('expected error');
    } catch (error) {
      if (!/Line 1/.test(error.message)) throw error;
    }
  });

  run('config validation', function () {
    const config = new Config();
    config.validate();
    config.blockSize = 12;
    let failed = false;
    try { config.validate(); } catch (error) { failed = true; }
    if (!failed) throw new Error('invalid block size accepted');
  });

  run('memory doubles and alignment', function () {
    const config = new Config();
    config.validate();
    const memory = new Memory(64);
    memory.writeDouble(16, 2.5);
    if (memory.readDouble(16) !== 2.5) throw new Error('double mismatch');
    memory.writeInt64(24, 123n);
    if (memory.readInt64(24) !== 123n) throw new Error('int64 mismatch');
    let failed = false;
    try { memory.checkAlignment(17, 4); } catch (error) { failed = true; }
    if (!failed) throw new Error('unaligned access accepted');
  });

  run('memory seeded 8-byte doubles', function () {
    const memory = new Memory(64);
    memory.seedRandom(123);
    for (let i = 0; i < 64; i += 8) {
      const value = memory.readDouble(i);
      if (value < 1 || value > 10) throw new Error('seeded value out of range');
    }
  });

  run('memory initializes the specified doubles at byte addresses', function () {
    const memory = new Memory(80);
    memory.seedRandom(123);
    const expected = [4, 2, 3, 6, 5, 10, 7, 8, 9, 9];
    expected.forEach(function (value, index) {
      const address = index * 8;
      if (memory.readDouble(address) !== value) throw new Error('wrong double at byte address ' + address);
      if (memory.readBytes(address, 8).length !== 8) throw new Error('double did not occupy eight bytes');
    });
  });

  run('cache hit miss write-back', function () {
    const config = new Config();
    config.cacheSize = 32;
    config.blockSize = 16;
    config.hitLatency = 1;
    config.missPenalty = 10;
    const memory = new Memory(64);
    memory.writeDouble(0, 1.5);
    const cache = new Cache(memory, config);
    const miss = cache.read(0, 8);
    if (miss.hit) throw new Error('first access should miss');
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    cache.advanceCycle();
    const hit = cache.read(8, 8);
    if (!hit.hit) throw new Error('same block should hit');
    const write = cache.write(8, new Uint8Array(8));
    if (!write.hit) throw new Error('write should hit');
    cache.flush();
  });

  run('cache writes are preserved during a pending fill', function () {
    const config = new Config();
    const memory = new Memory(64);
    memory.writeDouble(0, 1.25);
    const cache = new Cache(memory, config);
    if (cache.read(0, 8).hit) throw new Error('first access should miss');
    const first = new Uint8Array(8);
    new DataView(first.buffer).setFloat64(0, 7.5, true);
    const second = new Uint8Array(8);
    new DataView(second.buffer).setFloat64(0, 9.25, true);
    cache.write(0, first);
    cache.write(8, second);
    const cached = cache.peek(0, 8);
    if (new DataView(cached.buffer).getFloat64(0, true) !== 7.5) {
      throw new Error('pending-fill write was not applied to its cache line');
    }
    for (let cycle = 0; cycle < config.hitLatency + config.missPenalty; cycle++) cache.advanceCycle();
    cache.flush();
    if (memory.readDouble(0) !== 7.5 || memory.readDouble(8) !== 9.25) {
      throw new Error('pending-fill writes were not preserved through write-back');
    }
  });
}());
