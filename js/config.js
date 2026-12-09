/* Configuration defaults and validation shared by both simulation engines. */
class Config {
  constructor() {
    this.latencies = {
      'ADD.D': 2,
      'SUB.D': 2,
      'MUL.D': 10,
      'DIV.D': 40,
      'ADDI': 1,
      'SUBI': 1,
      'BRANCH': 1,
      'LOAD': 1,
      'STORE': 1
    };
    this.rsSizes = {
      fpAdd: 3,
      fpMul: 2,
      int: 3,
      load: 3,
      store: 3,
      queue: 8
    };
    this.cacheSize = 64;
    this.blockSize = 16;
    this.hitLatency = 1;
    this.missPenalty = 10;
    this.memorySize = 1024;
    this.seed = null;
    this.mode = 'tomasulo';
    this.cdbWidth = 1;
  }

  validate() {
    const errors = [];
    Object.keys(this.latencies).forEach((name) => {
      if (!Number.isInteger(this.latencies[name]) || this.latencies[name] < 1) {
        errors.push('Latency ' + name + ' must be an integer >= 1.');
      }
    });
    Object.keys(this.rsSizes).forEach((name) => {
      if (!Number.isInteger(this.rsSizes[name]) || this.rsSizes[name] < 1) {
        errors.push(name + ' size must be an integer >= 1.');
      }
    });
    [this.hitLatency, this.missPenalty].forEach((value) => {
      if (!Number.isInteger(value) || value < 1) errors.push('Hit latency and miss penalty must be integers >= 1.');
    });
    if (!Number.isInteger(this.blockSize) || this.blockSize < 8 || (this.blockSize & (this.blockSize - 1)) !== 0) {
      errors.push('Block size must be a power of two and >= 8.');
    }
    if (!Number.isInteger(this.cacheSize) || this.cacheSize <= 0 || this.cacheSize % this.blockSize !== 0) {
      errors.push('Cache size must be a positive multiple of block size.');
    }
    if (!Number.isInteger(this.memorySize) || this.memorySize <= 0 || this.memorySize % this.blockSize !== 0) {
      errors.push('Memory size must be a positive multiple of block size.');
    }
    if (errors.length) throw new Error(errors.join(' '));
  }

  clone() {
    const copy = new Config();
    copy.latencies = Object.assign({}, this.latencies);
    copy.rsSizes = Object.assign({}, this.rsSizes);
    copy.cacheSize = this.cacheSize;
    copy.blockSize = this.blockSize;
    copy.hitLatency = this.hitLatency;
    copy.missPenalty = this.missPenalty;
    copy.memorySize = this.memorySize;
    copy.seed = this.seed;
    copy.mode = this.mode;
    copy.cdbWidth = this.cdbWidth;
    return copy;
  }
}
