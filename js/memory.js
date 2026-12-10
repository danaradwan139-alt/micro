/* Byte-addressable memory backed by Uint8Array and seeded as 8-byte doubles. */
class Memory {
  constructor(size, options) {
    options = options || {};
    if (!Number.isInteger(size) || size <= 0) throw new Error('Memory size must be a positive integer.');
    this.size = size;
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
  }

  checkRange(address, size) {
    if (!Number.isInteger(address) || address < 0) throw new Error('Memory address must be a non-negative integer.');
    if (!Number.isInteger(size) || size <= 0) throw new Error('Invalid memory access size.');
    if (address + size > this.size) throw new Error('Memory access out of bounds: address ' + address + ', size ' + size + '.');
  }

  checkAlignment(address, size) {
    this.checkRange(address, size);
    if (address % size !== 0) throw new Error('Unaligned memory access at address ' + address + ' for size ' + size + '.');
  }

  seedRandom(seed) {
    let state = (seed === null || seed === undefined) ? 0x12345678 : Number(seed) >>> 0;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    for (let address = 0; address + 8 <= this.size; address += 8) {
      this.view.setFloat64(address, 1 + random() * 9, true);
    }
    [4, 2, 3, 6, 5, 10, 7, 8, 9, 9].forEach((value, index) => {
      const address = index * 8;
      if (address + 8 <= this.size) this.view.setFloat64(address, value, true);
    });
  }

  readUInt32(address) {
    this.checkAlignment(address, 4);
    return this.view.getUint32(address, true);
  }

  writeUInt32(address, value) {
    this.checkAlignment(address, 4);
    this.view.setUint32(address, value >>> 0, true);
  }

  readInt64(address) {
    this.checkAlignment(address, 8);
    return this.view.getBigInt64(address, true);
  }

  writeInt64(address, value) {
    this.checkAlignment(address, 8);
    this.view.setBigInt64(address, typeof value === 'bigint' ? value : BigInt(value), true);
  }

  readDouble(address) {
    this.checkAlignment(address, 8);
    return this.view.getFloat64(address, true);
  }

  writeDouble(address, value) {
    this.checkAlignment(address, 8);
    this.view.setFloat64(address, value, true);
  }

  readBytes(address, size) {
    this.checkRange(address, size);
    return this.bytes.slice(address, address + size);
  }

  writeBytes(address, bytes) {
    this.checkRange(address, bytes.length);
    this.bytes.set(bytes, address);
  }

  snapshot() {
    return this.bytes.slice();
  }
}
