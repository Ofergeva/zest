// Zest worker: runs the tests of one compiled test file, in its own process.
// Started by bin/zest.mjs with an IPC channel; reports one message per event:
//   { type: "load-error", error, output }
//   { type: "start", name }
//   { type: "result", name, status: "pass" | "fail" | "skip", ms, error?, output }
//   { type: "done" }
//
// argv: <compiled entry .js> <filter or ""> <timeout ms>
// env:  ZEST_LIB = absolute path of zest.zz (its frames are skipped when locating failures)

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const [entry, filter, timeoutArg] = process.argv.slice(2);
const timeoutMs = Number(timeoutArg) || 5000;
const zestLib = process.env.ZEST_LIB ? realpath(process.env.ZEST_LIB) : "";

function realpath(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return p;
	}
}

const send = (msg) => new Promise((resolve) => process.send(msg, resolve));

// ---- output capture: print() inside a test belongs to that test ----
let output = [];
for (const level of ["log", "info", "warn", "error", "debug"]) {
	console[level] = (...args) => {
		output.push(args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" "));
	};
}
function inspect(v) {
	try {
		return typeof v === "object" ? JSON.stringify(v) : String(v);
	} catch {
		return String(v);
	}
}
const takeOutput = () => {
	const out = output;
	output = [];
	return out;
};

// ---- mapping a stack trace back to a .zz line ----
const sourceCache = new Map();
function compiledInfo(jsFile) {
	if (!sourceCache.has(jsFile)) {
		let info = null;
		try {
			const lines = fs.readFileSync(jsFile, "utf8").split("\n");
			const header = /^\/\/ zz-source: (.+)$/.exec(lines[0]);
			if (header) info = { source: realpath(header[1]), lines };
		} catch {}
		sourceCache.set(jsFile, info);
	}
	return sourceCache.get(jsFile);
}

// The first stack frame in compiled ZZ code that isn't Zest itself -> { file, line }
function locate(err) {
	const stack = err && typeof err.stack === "string" ? err.stack : "";
	for (const m of stack.matchAll(/(file:\/\/[^\s()]+?):(\d+):(\d+)/g)) {
		let jsFile;
		try {
			jsFile = fileURLToPath(m[1]);
		} catch {
			continue;
		}
		const info = compiledInfo(jsFile);
		if (!info || info.source === zestLib) continue;
		// Nearest /*zz:N*/ marker at or before the failing position
		const lineIdx = Number(m[2]) - 1;
		const col = Number(m[3]) - 1;
		for (let i = lineIdx; i >= 0; i--) {
			const text = i === lineIdx ? info.lines[i].slice(0, col + 1) : info.lines[i];
			const markers = [...text.matchAll(/\/\*zz:(\d+)\*\//g)];
			if (markers.length > 0) return { file: info.source, line: Number(markers[markers.length - 1][1]) };
		}
		return { file: info.source, line: null };
	}
	return null;
}

function describeError(err) {
	if (err && err.zestTimeout) {
		return { kind: "timeout", message: `timed out after ${timeoutMs}ms (use --timeout to allow longer)` };
	}
	if (err && err.zest) {
		return { kind: err.zest.kind, message: err.zest.message, expected: err.zest.expected, actual: err.zest.actual, path: err.zest.path, location: locate(err) };
	}
	if (!(err instanceof Error)) {
		// ZZ's >X("...") throws the value itself: there is no stack trace to point at a line
		const shown = typeof err === "string" ? JSON.stringify(err) : inspect(err);
		return { kind: "thrown", message: `threw ${shown}`, note: "thrown with >X, which carries no stack trace, so the line is unknown" };
	}
	const message = `${err.name && err.name !== "Error" ? err.name + ": " : ""}${err.message}`;
	return { kind: "error", message, location: locate(err), stack: err.stack ? String(err.stack) : undefined };
}

// Run fn with a time limit. Sync infinite loops can't be interrupted here: the parent kills us.
async function withTimeout(fn) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject({ zestTimeout: true }), timeoutMs);
	});
	try {
		await Promise.race([Promise.resolve().then(fn), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

// ---- discovery: top-level, parameterless functions, in source order ----
const HOOKS = ["beforeAll", "afterAll", "beforeEach", "afterEach"];
const js = fs.readFileSync(entry, "utf8");
const declared = [...js.matchAll(/^(?:\/\*zz:\d+\*\/ )?(?:export )?(?:async )?function (\w+)\(\)/gm)].map((m) => m[1]);
const testNames = declared.filter((n) => /^test/.test(n));

let mod;
try {
	mod = await import(pathToFileURL(entry).href);
} catch (err) {
	await send({ type: "load-error", error: describeError(err), output: takeOutput() });
	process.exit(0);
}
const loadOutput = takeOutput();
if (loadOutput.length > 0) await send({ type: "load-output", output: loadOutput });

const hook = (name) => (declared.includes(name) && typeof mod[name] === "function" ? mod[name] : null);
const [beforeAll, afterAll, beforeEach, afterEach] = HOOKS.map(hook);

const only = process.env.ZEST_ONLY ? new Set(JSON.parse(process.env.ZEST_ONLY)) : null;
const selected = testNames.filter(
	(n) =>
		(!only || only.has(n)) &&
		(!filter || n.toLowerCase().includes(filter.toLowerCase()) || humanize(n).toLowerCase().includes(filter.toLowerCase())),
);
await send({ type: "plan", tests: selected, total: testNames.length });

function humanize(name) {
	return name.replace(/^test_?/, "").replace(/_/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/\b([A-Z])([a-z])/g, (_, a, b) => a.toLowerCase() + b).trim();
}

let setupError = null;
if (beforeAll && selected.length > 0) {
	try {
		await withTimeout(beforeAll);
	} catch (err) {
		setupError = describeError(err);
		setupError.message = `beforeAll failed: ${setupError.message}`;
	}
}

for (const name of selected) {
	await send({ type: "start", name, title: humanize(name) });
	const started = performance.now();
	let status = "pass";
	let error;
	if (setupError) {
		status = "fail";
		error = setupError;
	} else {
		try {
			if (beforeEach) await withTimeout(beforeEach);
			await withTimeout(mod[name]);
		} catch (err) {
			if (err && err.zestSkip) {
				status = "skip";
				error = { kind: "skip", message: err.message };
			} else {
				status = "fail";
				error = describeError(err);
			}
		}
		if (afterEach) {
			try {
				await withTimeout(afterEach);
			} catch (err) {
				if (status !== "fail") {
					status = "fail";
					error = describeError(err);
					error.message = `afterEach failed: ${error.message}`;
				}
			}
		}
	}
	await send({ type: "result", name, title: humanize(name), status, ms: Math.round(performance.now() - started), error, output: takeOutput() });
}

if (afterAll && selected.length > 0) {
	try {
		await withTimeout(afterAll);
	} catch (err) {
		const e = describeError(err);
		e.message = `afterAll failed: ${e.message}`;
		await send({ type: "result", name: "afterAll", title: "afterAll", status: "fail", ms: 0, error: e, output: takeOutput() });
	}
}

await send({ type: "done" });
process.exit(0);
