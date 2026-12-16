# Zest — unit testing for ZZ (v0.1)

```zz
<- { eq, near, fails } = "../zest/zest"
<- { Cart, Item, emptyCart } = "./cart"

Cart~cart = emptyCart()

Z beforeEach()
  cart = emptyCart().add("apple", 2, 0.5)
;

Z testAddsItems()
  eq(cart.items, [Item("apple", 2, 0.5)])
;

Z testSubtotal()
  near(cart.subtotal(), 1.0, 0.001)
;

Z addZero() cart.add("apple", 0, 0.5) ;
Z testRejectsZeroQuantity()
  fails(addZero)
;
```

```
$ zest
 FAIL  examples/cart/cart_test.zz (9 tests, 63ms)
  ✗ adds items (testAddsItems)

      values are not equal
      expected: [Item("apple", 2, 0.5)]
      actual:   [Item("apple", 3, 0.5)]
      first difference at value[0].qty (expected 2, got 3)

      at examples/cart/cart_test.zz:12
        10 |
        11 | Z testAddsItems()
      > 12 |   eq(cart.items, [Item("apple", 2, 0.5)])
        13 | ;

Tests: 1 failed, 8 passed, 9 total
Files: 1 failed, 1 total (0.07s)
```

## Writing tests

- A **test file** is named `*_test.zz`.
- A **test** is a top-level function with no parameters whose name starts with
  `test` (`testAddsItems`, `test_adds_items`). It doesn't need to be exported.
  Reports show the name humanized: "adds items".
- **Hooks**, also found by name: `beforeAll`, `afterAll`, `beforeEach`,
  `afterEach`. Keep shared state in top-level `~` variables and reset it in
  `beforeEach`.
- Everything else (helpers like `addZero` above) is left alone.
- Tests run in source order. Each file runs in its own process, so files can't
  affect each other.

ZZ has no lambdas, so code that should throw goes in a named function with no
parameters: `Z addZero() cart.add("apple", 0, 0.5) ;` then `fails(addZero)`.

## Assertions

Import what you use from `zest.zz` (path relative to your test file).

| Assertion | Passes when |
|---|---|
| `eq(actual, expected)` | deeply equal: structs, arrays, enums (with values), maps, `J` |
| `neq(actual, other)` | not deeply equal |
| `near(actual, expected, tolerance)` | floats within `tolerance` |
| `ok(cond)` / `notOk(cond)` | `cond` is `true` / `false` |
| `check(cond, why)` | `cond` is `true`; `why` is the failure message |
| `contains(text, part)` | string contains `part` |
| `includes(items, item)` | array has an element deeply equal to `item` |
| `fails(fn)` | calling `fn` throws |
| `failsWith(fn, part)` | calling `fn` throws an error whose message contains `part` |
| `fail(message)` | never: fails the test here |
| `skip(reason)` | stops the test and reports it as skipped |

The assertions are generic, so both sides must have the same type:
`eq(cart.items.len(), "2")` is a compile error, not a failing test. `{...}`
literals take the other side's type: `eq(counts, { apple: 2 })` compares maps.

Failures show expected vs. actual, the first difference inside nested values
(`value[0].qty`, `value.get("b")`), the `.zz` line of the assertion, and any
`print()` output from that test.

## Running

```bash
zest                          # every *_test.zz under the current folder
zest tests/ src/cart_test.zz  # folders and/or files (a file named explicitly runs whatever its name)
zest --filter discount        # only tests whose name contains "discount"
zest --verbose                # list passing tests and their output too
zest --timeout 10000          # per-test limit in ms (default 5000)
zest --json                   # machine-readable results
```

Run it as `node path/to/zest/bin/zest.mjs`, or link it (`npm link` in this
folder) to get a `zest` command. Exit code: 0 when everything passed, 1 when a
test or file failed or no tests were found, 2 for usage errors.

Compiled output goes to `.zest/` in the current folder; your source folders
stay clean. The ZZ compiler is found via `$ZZ_COMPILER` (path to
`dist/index.js`), then `zz` on PATH, then `../../zz/dist/index.js`.

## How it works

1. Each test file is compiled with `zz --outdir .zest/... --line-markers`.
   That writes the file and everything it imports into one folder. Each
   generated statement is tagged `/*zz:LINE*/` with its `.zz` line.
2. Zest finds the parameterless top-level `test…` functions and hooks in the
   compiled module (source order) and exports them.
3. A worker process imports the module, runs the hooks and tests, captures
   `print()` output per test, and sends results back over IPC. A failure's stack
   trace is mapped back to a `.zz` line through the markers.
4. Async tests time out after `--timeout`. A test that never yields (an
   infinite loop) gets its process killed, and the tests after it run in a
   fresh process. `beforeAll` runs again there.

## Self-tests

```bash
npm test          # runs zest on test/fixtures with --json and checks the results
npm run example   # the cart example
```

## Known limits

- **`>X(...)` has no location.** ZZ's throw compiles to `throw value`, which
  carries no stack trace. A test failing that way says what was thrown but not
  on which line. Assertions and JS runtime errors have lines.
- **Plain enum variants print as strings.** At runtime `Color.Red` is the
  string `"Red"`, so a failure shows `"Red"`. Variants with values print as
  `Rect(1, 2)`.
- **Whole floats print without `.0`** (`Circle(1)`), as JS prints them.
- **Importing Zest needs a relative path** (`"../zest/zest"`). ZZ has no
  package resolution beyond `std/` and `pkg/`.
- **No watch mode, no parallel files, no coverage yet.**
