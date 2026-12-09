# Phase 1 - Configuration, Parsing, Memory and Cache

This phase creates the basic building blocks used by the later Tomasulo and pipeline engines.

## Files in this phase

- `js/config.js`: stores default settings and validates them.
- `js/parser.js`: converts assembly text into instruction objects.
- `js/memory.js`: provides byte-addressable memory.
- `js/cache.js`: provides an associative data cache.
- `tests/tests.html` and `tests/tests.js`: run the Phase 1 tests in a browser.

## 1. `Config`

`Config` is a plain JavaScript class used with both engines.

Important fields:

- `latencies`: execution latency for each instruction category.
- `rsSizes`: reservation-station, buffer and queue sizes.
- `cacheSize`: total data-cache size in bytes.
- `blockSize`: number of bytes in one cache block.
- `hitLatency`: cycles for a cache hit.
- `missPenalty`: additional cycles for a cache miss.
- `memorySize`: total memory size in bytes.
- `seed`: seed used to create reproducible random memory.
- `cdbWidth`: number of CDB broadcasts allowed per cycle.

### `validate()`

This method checks:

- every latency is an integer of at least 1;
- every station/buffer/queue size is at least 1;
- block size is at least 8 and a power of two;
- cache size is a multiple of block size;
- memory size is a multiple of block size.

If validation fails, it throws one clear `Error` instead of allowing a broken simulator configuration.

### `clone()`

Creates a copy of the configuration. This is useful if later code needs to reset or compare configurations without modifying the original object.

## 2. `AssemblyParser`

The parser does not execute instructions. It only reads text and produces structured instruction objects.

Each parsed instruction is shaped approximately like:

```text
{
  pc,
  op,
  args,
  text,
  line,
  target
}
```

`pc` is the instruction's position in the instruction array, which makes it usable as a program counter.

### `parse(text)`

This method:

1. removes `//` and `;` comments;
2. removes carriage-return characters;
3. recognizes standalone or inline labels;
4. records labels as instruction indexes;
5. separates opcode from operands;
6. checks whether the opcode is supported;
7. checks operand count;
8. resolves branch labels to target PCs.

Example:

```text
LOOP:
ADDI R1,R1,#1
BNE R1,R2,LOOP
```

`LOOP` is stored as the PC of `ADDI`.

### `ParseError`

`ParseError` adds a line number to parser errors. For example:

```text
Line 4: Unsupported instruction "NOPE".
```

This makes errors visible and easier to correct.

### `validateOperands(instructions)`

Checks memory addressing syntax. Address operands must have the form:

```text
offset(baseRegister)
```

For example: `0(R1)`, `-8(R3)` or `16(F1)`.

### `parseAddress(text)`

Converts `offset(baseRegister)` into:

```text
{ offset: number, base: "R1" }
```

The parser does not calculate the effective address; the engine does that later because the base register may depend on another instruction.

### `parseRegister(text, kind)`

Converts a register name into a register index.

- `R1` becomes index `1`.
- `F4` becomes index `4`.
- The `kind` parameter prevents an FP instruction from accidentally using an integer register and vice versa.
- Register indexes must be from 0 through 31.

### `parseImmediate(text)`

Converts `#8`, `8`, `#-2` or `-2` into an integer. The `#` character is accepted as assembly syntax but removed before conversion.

## 3. `Memory`

`Memory` represents RAM as a `Uint8Array`. `Uint8Array` stores bytes, while `DataView` interprets those bytes as 32-bit integers, 64-bit integers or doubles.

Little-endian byte order is used consistently.

### `checkRange(address, size)`

Ensures that:

- address is a non-negative integer;
- access size is valid; 
- `address + size` does not extend past the memory boundary.

### `checkAlignment(address, size)`

Uses `checkRange` and additionally requires `address % size === 0`.

It means:

- 4-byte values must start on an address divisible by 4;
- 8-byte values must start on an address divisible by 8.

### `seedRandom(seed)`

Fills every complete 8-byte slot with a random double in the range `[1, 10)`.

The seed controls a small JavaScript integer random-number generator, so repeating the same seed recreates the same memory contents.

### `readDouble` and `writeDouble`

Read or write exactly 8 bytes as a JavaScript number using IEEE 754 double precision.

### `readInt64` and `writeInt64`

Read or write exactly 8 bytes using JavaScript `BigInt` values. `BigInt` avoids losing integer precision above JavaScript's safe-number limit.

### `readUInt32` and `writeUInt32`

Read or write exactly 4 bytes for instructions such as `LW` and `SW`.

### `snapshot()`

Returns a copy of all memory bytes. A copy is important because later simulation steps must not silently modify older snapshots.

## 4. `Cache`

`Cache` is a fully associative data cache. Every cache line can hold any memory block.

A memory address is divided as:

```text
blockNumber = floor(address / blockSize)
offset      = address % blockSize
tag         = blockNumber
```

The cache has no instruction-cache behavior.

### Cache line fields

- `valid`: whether the line contains real data.
- `dirty`: whether cached data differs from memory.
- `tag`: block number currently stored in the line.
- `data`: bytes contained in the block.
- `lru`: counter used to identify the least-recently-used line.

### `findLine(blockNumber)`

Searches all cache lines for a matching valid tag.

### `read(address, size)`

For a read:

1. validates alignment and range;
2. calculates block number and offset;
3. waits if the block currently has a fill in progress;
4. increments `hits` if the block is in cache;
5. increments `misses` and loads the block if not present.

A miss loads the whole block before returning the requested bytes.

### `write(address, bytes)`

Uses write-back and write-allocate:

- write hit: update cache bytes and set `dirty = true`;
- write miss: fetch the block, then write the bytes into it;
- dirty eviction: copy the old block back to memory.

No extra cycle is charged for a dirty eviction: it happens synchronously when replacement occurs.

### `allocate(blockNumber)`

Chooses an invalid line if available. Otherwise, it evicts the line with the smallest LRU counter.

If the evicted line is dirty, `allocate` writes its data back to memory first.

### `startFill(addressBlock)` and `advanceCycle()`

These methods track the remaining fill time for a missed block. They prevent a second access to the same block from starting during the fill.

### `peek(address, size)`

Reads bytes from an existing cache line without changing hit/miss counters. Phase 2 uses this to resolve a load whose cache fill completed by the cache or memory progress logic.

### `flush()`

Writes every valid dirty line back to memory. This is used to make cache write-back visible in final memory state.

### `getSnapshot()`

Returns readable cache-line values for the GUI or tests.

## 5. Addressing and Write Policy

- Addressing is byte-based.
- Memory indexing and cache tags use base 0.
- Cache block size is configurable.
- Cache replacement is LRU.
- Stores go only to cache first.
- Dirty cache lines remain dirty until eviction or final flush.
- Memory is the source of truth only after write-back or flush.

## 6. Phase 1 Tests

Open `tests/tests.html` directly in a browser. The test script checks:

- comments and label parsing;
- parse errors with line numbers;
- configuration validation;
- aligned memory reads/writes;
- random double seeding;
- cache hit/miss behavior;
- cache write and flush behavior.
