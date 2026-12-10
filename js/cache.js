/* Fully associative, write-back/write-allocate data cache with LRU replacement. */
class Cache {
  constructor(memory, config) {
    if (!memory) throw new Error('Cache requires a Memory instance.');
    if (!config) throw new Error('Cache requires a Config instance.');
    this.memory = memory;
    this.config = config;
    this.blockSize = config.blockSize;
    this.lineCount = config.cacheSize / config.blockSize;
    if (!Number.isInteger(this.lineCount) || this.lineCount < 1) throw new Error('Invalid cache geometry.');
    this.lines = [];
    this.hits = 0;
    this.misses = 0;
    this.lastAccess = null;
    this.fills = new Map();
    this.clock = 0;
    this.lruCounter = 0;
    for (let i = 0; i < this.lineCount; i++) {
      this.lines.push({
        valid: false,
        dirty: false,
        tag: -1,
        data: new Uint8Array(this.blockSize),
        lru: 0
      });
    }
  }

  reset() {
    this.hits = 0;
    this.misses = 0;
    this.lastAccess = null;
    this.fills.clear();
    this.clock = 0;
    this.lruCounter = 0;
    this.lines.forEach((line) => {
      line.valid = false;
      line.dirty = false;
      line.tag = -1;
      line.lru = 0;
      line.data.fill(0);
    });
  }

  findLine(blockNumber) {
    for (let i = 0; i < this.lines.length; i++) {
      if (this.lines[i].valid && this.lines[i].tag === blockNumber) return i;
    }
    return -1;
  }

  findFill(blockNumber) {
    return this.fills.has(blockNumber) ? this.fills.get(blockNumber) : null;
  }

  peek(address, size) {
    this.memory.checkRange(address, size);
    const blockNumber = Math.floor(address / this.blockSize);
    const lineIndex = this.findLine(blockNumber);
    if (lineIndex === -1) return null;
    const offset = address % this.blockSize;
    return this.lines[lineIndex].data.slice(offset, offset + size);
  }

  getLineBaseAddress(line) {
    return line.tag * this.blockSize;
  }

  startFill(blockNumber) {
    const fillTime = this.config.hitLatency + this.config.missPenalty;
    this.fills.set(blockNumber, { remaining: fillTime, total: fillTime });
  }

  advanceCycle() {
    this.clock++;
    this.fills.forEach((fill, blockNumber) => {
      fill.remaining--;
      if (fill.remaining <= 0) this.fills.delete(blockNumber);
    });
  }

  read(address, size) {
    this.memory.checkAlignment(address, size);
    const blockNumber = Math.floor(address / this.blockSize);
    const pending = this.findFill(blockNumber);
    if (pending) {
      const lineIndex = this.findLine(blockNumber);
      if (lineIndex !== -1) {
        const line = this.lines[lineIndex];
        line.lru = ++this.lruCounter;
        const offset = address % this.blockSize;
        const bytes = line.data.slice(offset, offset + size);
        this.lastAccess = { address: address, blockNumber: blockNumber, type: 'read', hit: false, fillWait: pending.remaining, line: lineIndex };
        return { hit: false, fillWait: pending.remaining, latency: pending.remaining, bytes: bytes, line: lineIndex };
      }
      this.fills.delete(blockNumber);
    }
    let lineIndex = this.findLine(blockNumber);
    if (lineIndex !== -1) {
      this.hits++;
      const line = this.lines[lineIndex];
      line.lru = ++this.lruCounter;
      this.lastAccess = { address: address, blockNumber: blockNumber, line: lineIndex, type: 'read', hit: true };
      const offset = address % this.blockSize;
      return { hit: true, fillWait: 0, latency: this.config.hitLatency, bytes: line.data.slice(offset, offset + size), line: lineIndex };
    }

    this.misses++;
    const base = blockNumber * this.blockSize;
    lineIndex = this.allocate(blockNumber);
    this.lines[lineIndex].data.set(this.memory.readBytes(base, this.blockSize), 0);
    this.lines[lineIndex].valid = true;
    this.lines[lineIndex].dirty = false;
    this.lines[lineIndex].tag = blockNumber;
    this.lines[lineIndex].lru = ++this.lruCounter;
    this.startFill(blockNumber);
    const offset = address % this.blockSize;
    this.lastAccess = { address: address, blockNumber: blockNumber, line: lineIndex, type: 'read', hit: false };
    return {
      hit: false,
      fillWait: this.config.hitLatency + this.config.missPenalty,
      latency: this.config.hitLatency + this.config.missPenalty,
      bytes: this.lines[lineIndex].data.slice(offset, offset + size),
      line: lineIndex
    };
  }

  write(address, bytes) {
    this.memory.checkAlignment(address, bytes.length);
    const blockNumber = Math.floor(address / this.blockSize);
    const pending = this.findFill(blockNumber);
    if (pending) {
      const lineIndex = this.findLine(blockNumber);
      if (lineIndex !== -1) {
        const line = this.lines[lineIndex];
        line.data.set(bytes, address % this.blockSize);
        line.dirty = true;
        line.lru = ++this.lruCounter;
        this.lastAccess = { address: address, blockNumber: blockNumber, line: lineIndex, type: 'write', hit: false, fillWait: pending.remaining };
        return { hit: false, fillWait: pending.remaining, latency: pending.remaining, line: lineIndex };
      }
      this.fills.delete(blockNumber);
    }
    let lineIndex = this.findLine(blockNumber);
    if (lineIndex !== -1) {
      this.hits++;
      const line = this.lines[lineIndex];
      const offset = address % this.blockSize;
      line.data.set(bytes, offset);
      line.dirty = true;
      line.lru = ++this.lruCounter;
      this.lastAccess = { address: address, blockNumber: blockNumber, line: lineIndex, type: 'write', hit: true };
      return { hit: true, fillWait: 0, latency: this.config.hitLatency, line: lineIndex };
    }

    this.misses++;
    lineIndex = this.allocate(blockNumber);
    const base = blockNumber * this.blockSize;
    this.lines[lineIndex].data.set(this.memory.readBytes(base, this.blockSize), 0);
    this.lines[lineIndex].valid = true;
    this.lines[lineIndex].tag = blockNumber;
    this.lines[lineIndex].dirty = true;
    this.lines[lineIndex].lru = ++this.lruCounter;
    const offset = address % this.blockSize;
    this.lines[lineIndex].data.set(bytes, offset);
    this.startFill(blockNumber);
    this.lastAccess = { address: address, blockNumber: blockNumber, line: lineIndex, type: 'write', hit: false };
    return {
      hit: false,
      fillWait: this.config.hitLatency + this.config.missPenalty,
      latency: this.config.hitLatency + this.config.missPenalty,
      line: lineIndex
    };
  }

  allocate(blockNumber) {
    let victim = -1;
    for (let i = 0; i < this.lines.length; i++) {
      if (!this.lines[i].valid) return i;
    }
    let oldest = Infinity;
    for (let i = 0; i < this.lines.length; i++) {
      if (this.lines[i].lru < oldest) {
        oldest = this.lines[i].lru;
        victim = i;
      }
    }
    const evicted = this.lines[victim];
    if (evicted.dirty) {
      const base = evicted.tag * this.blockSize;
      this.memory.writeBytes(base, evicted.data);
    }
    this.fills.delete(evicted.tag);
    evicted.valid = false;
    evicted.dirty = false;
    evicted.tag = -1;
    evicted.data.fill(0);
    return victim;
  }

  flush() {
    this.lines.forEach((line) => {
      if (line.valid && line.dirty) {
        const base = line.tag * this.blockSize;
        this.memory.writeBytes(base, line.data);
        line.dirty = false;
      }
    });
  }

  getSnapshot() {
    return this.lines.map((line, index) => ({
      line: index,
      valid: line.valid,
      dirty: line.dirty,
      tag: line.tag,
      baseAddress: line.valid ? line.tag * this.blockSize : null,
      lru: line.lru,
      bytes: Array.from(line.data)
    }));
  }
}
