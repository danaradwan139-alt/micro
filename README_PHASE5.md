# Phase 5 - Graphical User Interface

Phase 5 connects the engine classes to a browser-only interface. The app is implemented in:

- `index.html`
- `style.css`
- `js/gui.js`

No build step or web server is required.

## Opening the App

Double-click `index.html`, or open it by entering:

```text
file:///D:/apps/micro/index.html
```

All scripts are ordinary `<script>` tags. ES modules are not used because `file://` pages do not reliably support module imports.

## Layout

The GUI contains:

- a control toolbar;
- a program textarea;
- a configuration form;
- an instruction listing;
- tabbed timing, station, register, cache/memory and log views;
- an error/message area;
- a cycle counter.

## Controls

### Load File

The file input uses `FileReader` to load a `.txt` assembly file into the program textarea.

### Assemble/Reset

Assemble:

1. reads the configuration fields;
2. validates the configuration;
3. parses the program;
4. validates operand formats;
5. creates random seeded memory;
6. creates an empty cache;
7. constructs the selected engine;
8. applies register and memory preloads;
9. resets history.

The selected mode is `Tomasulo` or `Regular Pipeline`.

Switching modes resets the engine and rebuilds all state.

### Step

Calls exactly one `step()` on the active engine. The result is stored as a history snapshot and rendered.

### Back

Moves to the previous snapshot and restores the engine visible state from that snapshot. It does not modify the original program or configuration.

### Run N cycles

Reads the numeric cycle count and calls `step()` that many times, stopping if the engine is finished or an error occurs.

### Play/Pause

Starts a browser interval. The speed slider controls ticks per second.

Pause stops the interval without changing engine state.

### Run to End

Calls `runToEnd()` for the pipeline or repeatedly calls `step()` for Tomasulo until termination or the safety limit.

## Configuration Form

The form exposes:

- every execution latency;
- reservation station and buffer sizes;
- instruction queue size;
- cache size, block size and latencies;
- memory size;
- random-memory seed.

Invalid values are passed to `Config.validate()`. Errors are shown in `messageArea` instead of only in the browser console.

## Preloads

The preload textarea accepts:

```text
R1 = 5
F4 = 2.5
MEM[16] = 3.5
MEM[24] = 123
```

Rules:

- `R` names are integer registers;
- `F` names are floating registers;
- memory preloads with a decimal point use `double`;
- memory preloads without a decimal point use 8-byte integer.

The application validates register names and numeric values.

## Program Listing

The program listing shows:

- static PC;
- source line number;
- instruction text.

The listing highlights the queue head in Tomasulo mode and the current instruction area in pipeline mode.

The original editor remains editable.

## Timing Table

Tomasulo:

- instruction;
- dynamic iteration;
- issue cycle;
- execution start;
- execution end;
- CDB write;
- note.

Flushed dynamic instructions are displayed with struck-through styling.

Pipeline:

- instruction;
- dynamic iteration;
- IF/ID/EX/MEM/WB;
- cycle-by-cycle grid;
- `S` for stall cycles.

Only the first `snapshot.cycle` cycles are visually completed.

## Reservation Stations

Tomasulo displays one table for each group:

- FP add;
- FP mul;
- integer;
- load buffers;
- store buffers.

Rows show:

- name;
- busy state;
- opcode;
- Vj;
- Vk;
- Qj;
- Qk;
- address;
- remaining cycles;
- state.

Busy rows receive a highlighted background.

The instruction queue is shown below the station tables.

## Registers

The GUI displays separate integer and FP tables.

Each row shows:

- register index;
- register name;
- current value;
- producer tag `Qi`.

R0 is always shown as zero.

## Cache View

The cache table shows:

- line number;
- valid;
- dirty;
- tag;
- base address;
- LRU counter;
- bytes in hexadecimal.

Hit and miss counters are shown above the table.

Dirty cache lines receive a highlighted row.

## Memory View

The memory table is scrollable and displays every 8-byte block:

- byte address;
- 8 bytes in hexadecimal;
- interpreted little-endian double;
- interpreted little-endian int64;
- dirty-cache overlay marker.

The overlay distinguishes cached dirty values from stale or unmodified memory values.

## Branch Predictor

The predictor panel shows:

- the 2-bit binary state;
- a taken or not-taken description.

## Event Log

The event panel is a chronological text display for the active engine cycle. Events include:

- CDB conflicts;
- cache hits/misses;
- address-clash waits;
- branch outcomes;
- misprediction flushes.

## Statistics

The log tab shows:

- total cycles;
- dynamic instruction count;
- IPC;
- cache hits;
- cache misses;
- branch mispredictions;
- flush count.

## Snapshot History

Each Step or Run action stores a plain snapshot returned by the engine. Back moves history index and restores visible register, memory, cache and Tomasulo-state values.

Snapshots prevent the interface from depending on mutable engine internals for Back.

## Error Handling

The visible red message area receives parse, configuration, alignment, bounds, division and safety-limit errors.
