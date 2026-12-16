#!/usr/bin/env node
// zest — unit test runner for ZZ
//
//   zest [files or folders...] [--filter text] [--timeout ms] [--verbose] [--json]
//
// Folders are searched recursively for *_test.zz files (skipping node_modules, .zest,
// compiled, .git). Each test file is compiled into .zest/ and run in its own process.
// Tests are top-level functions with no parameters whose name starts with `test`.
//
// The ZZ compiler is found via $ZZ_COMPILER (path to dist/index.js), then a `zz`
// binary on PATH, then the sibling checkout ../../zz/dist/index.js.

import { spawnSync, fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ZEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ZEST_LIB = path.join(ZEST_DIR, "zest.zz");
const WORKER = path.join(ZEST_DIR, "bin", "worker.mjs");
const SKIP_DIRS = new Set(["node_modules", ".zest", "compiled", ".git"]);

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const opts = { paths: [], filter: "", timeout: 5000, verbose: false, json: false };
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === "--filter") opts.filter = args[++i] ?? "";
	else if (a === "--timeout") opts.timeout = Number(args[++i]);
	else if (a === "--verbose" || a === "-v") opts.verbose = true;
	else if (a === "--json") opts.json = true;
	else if (a === "--help" || a === "-h") {
		console.log("usage: zest [files or folders...] [--filter text] [--timeout ms] [--verbose] [--json]");
		process.exit(0);
	} else if (a.startsWith("-")) {
		console.error(`zest: unknown option ${a}`);
		process.exit(2);
	} else opts.paths.push(a);
}
if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) {
	console.error("zest: --timeout needs a positive number of milliseconds");
	process.exit(2);
}
if (opts.paths.length === 0) opts.paths.push(".");

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

const useColor = !opts.json && process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = { red: paint(31), green: paint(32), yellow: paint(33), dim: paint(2), bold: paint(1), inverseRed: paint("41;97;1"), inverseGreen: paint("42;30;1") };
const out = (s = "") => {
	if (!opts.json) process.stdout.write(s + "\n");
};
const rel = (p) => path.relative(process.cwd(), p) || p;
const indent = (text, pad) => text.split("\n").map((l) => (l ? pad + l : l)).join("\n");

// ---------------------------------------------------------------------------
// Compiler
// ---------------------------------------------------------------------------

function findCompiler() {
	if (process.env.ZZ_COMPILER) return [process.execPath, process.env.ZZ_COMPILER];
	const onPath = spawnSync("which", ["zz"], { encoding: "utf8" });
	if (onPath.status === 0 && onPath.stdout.trim()) return [onPath.stdout.trim()];
	const sibling = path.resolve(ZEST_DIR, "../../zz/dist/index.js");
	if (fs.existsSync(sibling)) return [process.execPath, sibling];
	console.error("zest: ZZ compiler not found. Set ZZ_COMPILER=/path/to/zz/dist/index.js");
	process.exit(2);
}
const COMPILER = findCompiler();

// Compile a test file and everything it imports into its own folder under .zest/
function compile(testFile) {
	const relPath = path.relative(process.cwd(), testFile);
	const safe = relPath.split(path.sep).map((seg) => (seg === ".." ? "_" : seg)).join(path.sep);
	const outDir = path.join(process.cwd(), ".zest", safe.replace(/\.zz$/, ""));
	const [cmd, ...pre] = COMPILER;
	const res = spawnSync(cmd, [...pre, testFile, "--outdir", outDir, "--line-markers"], { encoding: "utf8" });
	const text = `${res.stdout || ""}${res.stderr || ""}`.trim();
	if (res.status !== 0) return { error: text.replace(/^Compilation errors:\n/, "") || `compiler exited with ${res.status}` };

	// Compiled ZZ is ES modules
	const cacheRoot = path.join(process.cwd(), ".zest");
	if (!fs.existsSync(path.join(cacheRoot, "package.json"))) {
		fs.writeFileSync(path.join(cacheRoot, "package.json"), '{ "type": "module" }\n');
	}

	const entry = path.join(outDir, path.basename(testFile, ".zz") + ".js");
	exportTests(entry);
	return { entry };
}

// Tests don't have to be exported (->) in the .zz file: export the top-level
// test functions and hooks of the compiled module so the worker can call them.
function exportTests(entry) {
	const js = fs.readFileSync(entry, "utf8");
	const missing = [];
	for (const m of js.matchAll(/^(?:\/\*zz:\d+\*\/ )?(export )?(?:async )?function (\w+)\(\)/gm)) {
		const [, exported, name] = m;
		if (!exported && (/^test/.test(name) || ["beforeAll", "afterAll", "beforeEach", "afterEach"].includes(name))) missing.push(name);
	}
	if (missing.length > 0) fs.writeFileSync(entry, `${js}\nexport { ${missing.join(", ")} };\n`);
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function findTestFiles(p, explicit) {
	const abs = path.resolve(p);
	if (!fs.existsSync(abs)) {
		console.error(`zest: no such file or folder: ${p}`);
		process.exit(2);
	}
	const stat = fs.statSync(abs);
	if (stat.isFile()) {
		if (!abs.endsWith(".zz")) {
			console.error(`zest: not a .zz file: ${p}`);
			process.exit(2);
		}
		return [abs]; // a file named explicitly runs whatever its name
	}
	const found = [];
	for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isDirectory()) {
			if (!SKIP_DIRS.has(entry.name)) found.push(...findTestFiles(path.join(abs, entry.name), false));
		} else if (entry.name.endsWith("_test.zz")) {
			found.push(path.join(abs, entry.name));
		}
	}
	return found;
}

// ---------------------------------------------------------------------------
// Running one file
// ---------------------------------------------------------------------------

function runFile(testFile) {
	return new Promise(async (resolve) => {
		const file = { file: rel(testFile), status: "pass", tests: [], ms: 0 };
		const started = Date.now();

		const compiled = compile(testFile);
		if (compiled.error) {
			file.status = "fail";
			const message = compiled.error.split("\n").map((l) => l.replace(/^  /, "")).join("\n");
			file.error = { kind: "compile", message: `compile error:\n${message}` };
			file.ms = Date.now() - started;
			return resolve(file);
		}

		// A test that never yields gets its process killed; the tests after it then run in a
		// fresh process (beforeAll runs again there).
		let only = null;
		while (true) {
			const run = await runWorker(compiled.entry, only);
			file.tests.push(...run.results);
			if (run.loadError) {
				file.error = { ...run.loadError, message: `the test file failed while loading: ${run.loadError.message}` };
			}
			if (run.loadOutput?.length) file.loadOutput = run.loadOutput;
			if (run.stray) file.strayOutput = [file.strayOutput, run.stray].filter(Boolean).join("\n");
			if (run.plan && file.total === undefined) file.total = run.plan.total;
			if (run.crash && !run.hung) file.error = { kind: "crash", message: run.crash };
			if (!run.hung || !run.plan) break;
			const done = new Set(file.tests.map((t) => t.name));
			const remaining = run.plan.tests.filter((n) => !done.has(n));
			if (remaining.length === 0) break;
			only = remaining;
		}

		if (file.error || file.tests.some((t) => t.status === "fail")) file.status = "fail";
		else if (file.tests.length === 0) file.status = file.total === 0 ? "empty" : "filtered";
		file.ms = Date.now() - started;
		resolve(file);
	});
}

// Run (some of) the tests of a compiled file in a new worker process
function runWorker(entry, only) {
	return new Promise((resolve) => {
		const run = { results: [], plan: null, hung: false, finished: false, stray: "" };
		const child = fork(WORKER, [entry, opts.filter, String(opts.timeout)], {
			env: { ...process.env, ZEST_LIB, ZEST_ONLY: only ? JSON.stringify(only) : "" },
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		});
		// Output written straight to stdout/stderr (not via print)
		child.stdout.on("data", (d) => (run.stray += d));
		child.stderr.on("data", (d) => (run.stray += d));

		let current = null;
		// Watchdog for code that never yields (sync infinite loops): no message for too long
		let watchdog;
		const arm = () => {
			clearTimeout(watchdog);
			watchdog = setTimeout(() => {
				run.hung = true;
				if (current) {
					run.results.push({
						name: current.name,
						title: current.title,
						status: "fail",
						ms: opts.timeout,
						error: { kind: "timeout", message: `timed out after ${opts.timeout}ms: the test never yielded, so its process was killed` },
						output: [],
					});
				} else {
					run.loadError = { kind: "timeout", message: `stopped responding for ${opts.timeout}ms` };
				}
				child.kill("SIGKILL");
			}, opts.timeout + 2000);
		};
		arm();

		child.on("message", (msg) => {
			arm();
			if (msg.type === "start") current = msg;
			else if (msg.type === "result") {
				current = null;
				run.results.push(msg);
			} else if (msg.type === "load-error") {
				run.loadError = msg.error;
				run.loadOutput = msg.output;
			} else if (msg.type === "load-output") run.loadOutput = msg.output;
			else if (msg.type === "plan") run.plan = msg;
			else if (msg.type === "done") run.finished = true;
		});

		child.on("exit", (code, signal) => {
			clearTimeout(watchdog);
			if (!run.finished && !run.hung && !run.loadError) run.crash = `the test process exited unexpectedly (${signal || `code ${code}`})`;
			run.stray = run.stray.trim();
			resolve(run);
		});
	});
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function codeFrame(location) {
	if (!location || !location.line) return "";
	let lines;
	try {
		lines = fs.readFileSync(location.file, "utf8").split("\n");
	} catch {
		return "";
	}
	const from = Math.max(1, location.line - 2);
	const to = Math.min(lines.length, location.line + 1);
	const width = String(to).length;
	const frame = [];
	for (let n = from; n <= to; n++) {
		const mark = n === location.line ? c.red(">") : " ";
		const text = `${mark} ${String(n).padStart(width)} | ${lines[n - 1]}`;
		frame.push(n === location.line ? text : c.dim(text));
	}
	return frame.join("\n");
}

function reportError(error, pad) {
	const lines = [];
	if (error.kind === "eq" || error.expected !== undefined) {
		lines.push(error.message);
		lines.push(`${c.green("expected:")} ${error.expected}`);
		lines.push(`${c.red("actual:  ")} ${error.actual}`);
		if (error.path) lines.push(c.dim(`first difference at ${error.path}`));
	} else {
		lines.push(error.message);
	}
	if (error.location) {
		lines.push("");
		lines.push(c.dim(`at ${rel(error.location.file)}${error.location.line ? `:${error.location.line}` : ""}`));
		const frame = codeFrame(error.location);
		if (frame) lines.push(frame);
	} else if (error.note) {
		lines.push(c.dim(error.note));
	} else if (error.stack && error.kind === "error") {
		lines.push(c.dim(error.stack.split("\n").slice(1, 4).join("\n")));
	}
	out(indent(lines.join("\n"), pad));
}

function reportFile(file) {
	const label =
		file.status === "fail" ? c.inverseRed(" FAIL ") : file.status === "pass" ? c.inverseGreen(" PASS ") : c.yellow(file.status === "empty" ? " NONE " : " SKIP ");
	const count = file.tests.length ? c.dim(` (${file.tests.length} test${file.tests.length === 1 ? "" : "s"}, ${file.ms}ms)`) : "";
	out(`${label} ${file.file}${count}`);

	if (file.status === "empty") out(c.dim("       no test functions found (names must start with `test`)"));

	if (file.error) {
		out();
		reportError(file.error, "    ");
		if (file.loadOutput?.length) out(indent(c.dim("output:\n" + file.loadOutput.join("\n")), "    "));
		out();
	}

	for (const t of file.tests) {
		const show = opts.verbose || t.status !== "pass";
		if (!show) continue;
		const ms = t.ms >= 20 ? c.dim(` (${t.ms}ms)`) : "";
		if (t.status === "pass") out(`  ${c.green("✓")} ${t.title}${ms}`);
		else if (t.status === "skip") out(`  ${c.yellow("○")} ${t.title} ${c.dim(`(skipped: ${t.error.message})`)}`);
		else {
			out(`  ${c.red("✗")} ${c.bold(t.title)} ${c.dim(`(${t.name})`)}`);
			out();
			reportError(t.error, "      ");
			if (t.output?.length) {
				out();
				out(indent(c.dim("output:\n") + t.output.join("\n"), "      "));
			}
			out();
		}
		if (opts.verbose && t.status !== "fail" && t.output?.length) out(indent(c.dim(t.output.join("\n")), "      "));
	}
	if (file.strayOutput && (file.status === "fail" || opts.verbose)) out(indent(c.dim(file.strayOutput), "    "));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const files = [...new Set(opts.paths.flatMap((p) => findTestFiles(p, true)))];
if (files.length === 0) {
	if (opts.json) console.log(JSON.stringify({ files: [], summary: { files: 0, tests: 0 } }));
	else console.error(`zest: no *_test.zz files found in ${opts.paths.join(", ")}`);
	process.exit(1);
}

const startedAll = Date.now();
const results = [];
for (const f of files) {
	const r = await runFile(f);
	results.push(r);
	reportFile(r);
}

const tests = results.flatMap((r) => r.tests);
const count = (s) => tests.filter((t) => t.status === s).length;
const summary = {
	files: results.length,
	filesFailed: results.filter((r) => r.status === "fail").length,
	tests: tests.length,
	passed: count("pass"),
	failed: count("fail"),
	skipped: count("skip"),
	ms: Date.now() - startedAll,
};

if (opts.json) {
	console.log(JSON.stringify({ files: results, summary }, null, 2));
} else {
	const parts = [];
	if (summary.failed) parts.push(c.red(`${summary.failed} failed`));
	if (summary.skipped) parts.push(c.yellow(`${summary.skipped} skipped`));
	parts.push(c.green(`${summary.passed} passed`));
	out();
	out(`${c.bold("Tests:")} ${parts.join(", ")}, ${summary.tests} total`);
	out(`${c.bold("Files:")} ${summary.filesFailed ? c.red(`${summary.filesFailed} failed`) + ", " : ""}${summary.files} total ${c.dim(`(${(summary.ms / 1000).toFixed(2)}s)`)}`);
	if (opts.filter && summary.tests === 0) out(c.yellow(`no test names match --filter "${opts.filter}"`));
}

const failed = summary.filesFailed > 0 || (opts.filter === "" && summary.tests === 0);
process.exit(failed ? 1 : 0);
