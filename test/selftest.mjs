// Zest's own tests: run the CLI on the fixtures with --json and check what it reports.
//   node test/selftest.mjs

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(ROOT, "test", "fixtures");
const CLI = path.join(ROOT, "bin", "zest.mjs");

let failures = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `\n     got      ${JSON.stringify(actual)}\n     expected ${JSON.stringify(expected)}`}`);
};

function zest(...args) {
	const res = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8" });
	let json = null;
	try {
		json = JSON.parse(res.stdout);
	} catch {}
	return { code: res.status, json, stdout: res.stdout, stderr: res.stderr };
}

const byName = (file) => Object.fromEntries(file.tests.map((t) => [t.name, t]));

// ---- passing file: hooks, every assertion's passing case ----
{
	const r = zest(path.join(FIX, "passing.zz"), "--json");
	check("passing: exit code 0", r.code, 0);
	const f = r.json.files[0];
	check("passing: all tests pass, in source order", f.tests.map((t) => [t.name, t.status]), [
		["testFirstSeesOneSetup", "pass"],
		["testSecondSeesHooksInOrder", "pass"],
		["testDeepEquality", "pass"],
		["testConditionsAndText", "pass"],
		["testErrors", "pass"],
		["test_snake_case_names_work", "pass"],
	]);
	check("passing: names are humanized", f.tests.map((t) => t.title).slice(0, 2).concat(f.tests[5].title), ["first sees one setup", "second sees hooks in order", "snake case names work"]);
	check("passing: helper functions are not run as tests", f.tests.length, 6);
}

// ---- failing file: one failure per assertion, with the right line ----
{
	const r = zest(path.join(FIX, "failing.zz"), "--json", "--timeout", "300");
	check("failing: exit code 1", r.code, 1);
	const t = byName(r.json.files[0]);
	const line = (name) => t[name].error.location?.line ?? null;
	check("failing: summary", [r.json.summary.passed, r.json.summary.failed, r.json.summary.skipped], [1, 13, 1]);
	check("eq: struct arrays show expected/actual and first difference", [t.testEqStructsDiffer.error.expected, t.testEqStructsDiffer.error.actual, t.testEqStructsDiffer.error.path], [
		"[Point(1, 2), Point(3, 5)]",
		"[Point(1, 2), Point(3, 4)]",
		"value[1].y (expected 5, got 4)",
	]);
	check("eq: located at the assertion's line", line("testEqStructsDiffer"), 10);
	check("eq: print() output is attached to the failing test", t.testEqStructsDiffer.output, ["this output belongs to the failing test"]);
	check("eq: enums with values", [t.testEqEnumsDiffer.error.expected, t.testEqEnumsDiffer.error.actual], ["Circle(1)", "Rect(1, 2)"]);
	check("eq: maps, first difference by key", t.testEqMapsDiffer.error.path, 'value.get("b") (expected 3, got 2)');
	check("near / ok / check / contains / includes lines", ["testNear", "testOk", "testCheck", "testContains", "testIncludes"].map(line), [23, 27, 31, 35, 39]);
	check("check: uses the given explanation", t.testCheck.error.message, "the cart should be empty");
	check("fails: function that returns normally", t.testFailsButDoesNot.error.message, "expected divideByOne() to throw, but it returned normally");
	check("failsWith: wrong message", t.testFailsWithWrongMessage.error.actual, '"division by zero"');
	check(">X in an imported module: reported, without a line", [t.testRuntimeErrorInImportedModule.error.kind, t.testRuntimeErrorInImportedModule.error.message], ["thrown", 'threw "division by zero"']);
	check("fail()", [t.testFail.status, t.testFail.error.message, line("testFail")], ["fail", "not written yet", 59]);
	check("skip()", [t.testSkipped.status, t.testSkipped.error.message], ["skip", "waiting for the API"]);
	check("async timeout", [t.testTimesOut.status, t.testTimesOut.error.kind], ["fail", "timeout"]);
	check("helpers are not tests", "helperNotATest" in t, false);
}

// ---- --filter ----
{
	const r = zest(path.join(FIX, "failing.zz"), "--json", "--filter", "eq maps");
	check("--filter matches humanized names", r.json.files[0].tests.map((t) => t.name), ["testEqMapsDiffer"]);
	const r2 = zest(path.join(FIX, "passing.zz"), "--json", "--filter", "testErrors");
	check("--filter matches function names", [r2.code, r2.json.files[0].tests.map((t) => t.name)], [0, ["testErrors"]]);
}

// ---- files that never get to run tests ----
{
	const r = zest(path.join(FIX, "broken_compile.zz"), "--json");
	check("compile error: file fails with the compiler's message", [r.code, r.json.files[0].error.kind, r.json.files[0].error.message.includes("argument 2 to 'eq' should be int, got string")], [1, "compile", true]);

	const r2 = zest(path.join(FIX, "broken_load.zz"), "--json");
	check("load error: reported with the top-level output", [r2.code, r2.json.files[0].error.kind, r2.json.files[0].loadOutput], [1, "thrown", ["loading..."]]);

	const r3 = zest(path.join(FIX, "empty.zz"), "--json");
	check("no tests in a file: status empty, run fails", [r3.code, r3.json.files[0].status], [1, "empty"]);
}

// ---- a test that never yields: killed, the rest still runs ----
{
	const r = zest(path.join(FIX, "infinite.zz"), "--json", "--timeout", "300");
	const f = r.json.files[0];
	check("sync infinite loop: killed, next test still runs", f.tests.map((t) => [t.name, t.status, t.error?.kind ?? null]), [
		["testSpinsForever", "fail", "timeout"],
		["testAfterTheLoop", "pass", null],
	]);
}

// ---- discovery ----
{
	const r = zest("examples", "--json");
	check("folders: finds *_test.zz recursively and they pass", [r.code, r.json.files.map((f) => f.file)], [0, [path.join("examples", "cart", "cart_test.zz")]]);
	const r2 = zest(FIX, "--json");
	check("folders: fixtures (no _test suffix) are not discovered", [r2.code, r2.json.files.length], [1, 0]);
	const r3 = zest("does/not/exist");
	check("missing path: usage error", r3.code, 2);
}

// ---- compiled output stays out of the source tree ----
{
	const strays = fs.readdirSync(FIX).filter((f) => f.endsWith(".js"));
	check("no .js files written next to the sources", strays, []);
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
