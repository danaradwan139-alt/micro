# Phase 6 - Samples, Full Tests and Project Report

Phase 6 packages the simulator for demonstration and validates both simulation modes against a simple sequential interpreter.

## Sample Programs

The `samples/` directory contains standalone assembly text programs:

- `01_loop.txt`: FP loop from the project example;
- `02_renaming_raw_war_waw.txt`: register dependency/renaming example;
- `03_store_then_load.txt`: store-to-load dependency;
- `04_load_then_store.txt`: load-to-store dependency;
- `05_independent_memory.txt`: independent addresses;
- `06_cache_accesses.txt`: repeated blocks and eviction;
- `07_branch_loop.txt`: loop branch and exit;
- `08_cdb_conflict.txt`: simultaneous result demonstration;
- `09_no_loop_branch.txt`: taken branch without a loop.

Preload values are included in source comments. Use the GUI preload field for those values. The CDB sample should be run with `MUL.D` latency set to 1 to align the FP add and multiply completions. To force a cache eviction quickly, set cache size and block size to 16 bytes.

## Full Browser Test Runner

Open `tests/tests.html` directly in a browser. It loads the existing focused Phase 1-4 tests followed by `phase6_tests.js`.

The result page prints each pass/fail case and a final count.

## Sequential Reference Interpreter

`phase6_tests.js` includes a compact interpreter that has no pipeline timing or cache model.

It executes each instruction in program order and directly updates:

- the integer register file;
- the FP register file;
- byte-addressable memory.

It supports the same integer, FP, memory and branch operations used by test cases.

For each end-to-end case:

1. deterministic memory and preload values are created;
2. the reference interpreter runs the parsed program;
3. Tomasulo runs the program to completion;
4. Pipeline runs the same program to completion;
5. the two simulator outputs are compared with the reference.

All 32 integer registers, all 32 FP registers and every memory byte are compared. Floating-point comparisons allow only a very small relative tolerance to avoid failures from harmless floating-point representation differences.

The cases cover RAW dependencies, FP register renaming, stores and loads to overlapping addresses, independent memory operations, cache miss/eviction sequences, branch loops, taken branches, and integer/FP memory formats.

The CDB-specific test also checks that a simultaneous request is logged with the oldest result winning and the younger request waiting.

## Project Report

The root `README.md` is the project report and explains:

- opening the app and test runner;
- source structure and supported instruction format;
- timing convention;
- cache addressing, replacement and write policy;
- CDB arbitration and register renaming;
- predictor and branch flush policy;
- memory address-clash handling;
- regular pipeline schedule;
- sample programs and their expected results.
