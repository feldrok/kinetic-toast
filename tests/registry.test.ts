import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { SWAP_COLLAPSE_MS } from "../registry/kinetic-toast/constants";
import type * as Registry from "../registry/kinetic-toast/toast";

interface ToastSnapshot {
	id: string;
	title?: string;
	exiting?: boolean;
}

interface ToastStore {
	getSnapshot?: () => ToastSnapshot[];
	subscribe?: (listener: () => void) => () => void;
	toasts?: ToastSnapshot[];
	listeners?: Set<() => void>;
}

// Expose the inline store to exercise its notification order without adding a
// testing export to the installed registry component.
const adapter = new URL("../registry/kinetic-toast/toast.tsx", import.meta.url);
const { outputs: [adapterModule] } = await Bun.build({
	entrypoints: [adapter.pathname],
	packages: "external",
	plugins: [{
		name: "test-registry-store",
		setup(build) {
			build.onLoad({ filter: /[/\\]toast\.tsx$/ }, async ({ path }) => ({
				contents: `${await Bun.file(path).text()}\nexport { store };\n`,
				loader: "tsx",
			}));
		},
	}],
});
const code = (await adapterModule.text()).replace(/^(import .+ from )"([^"]+)";$/gm, (_, prefix, specifier) =>
	`${prefix}${JSON.stringify(Bun.resolveSync(specifier, import.meta.dir))};`,
);
const { kinetic, Toaster, store } = await import(
	`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
) as typeof Registry & { store: ToastStore };

function snapshot() {
	return store.getSnapshot ? store.getSnapshot() : store.toasts!;
}

function subscribe(listener: () => void) {
	if (store.subscribe) return store.subscribe(listener);
	store.listeners!.add(listener);
	return () => store.listeners!.delete(listener);
}

// The tests use React's actual client renderer. This host implements the DOM
// operations used by the registry, without adding a browser or a dependency.
class HostNode extends EventTarget {
	children: HostNode[] = [];
	parentNode: HostNode | null = null;
	attributes = new Map<string, string>();
	style: {
		top?: string;
		right?: string;
		setProperty: (name: string, value: string) => void;
	} = {
		setProperty(name, value) {
			Object.assign(this, { [name]: value });
		},
	};
	namespaceURI = "http://www.w3.org/1999/xhtml";
	textContent = "";
	scrollWidth = 0;
	scrollHeight = 0;
	private capturedPointer: number | undefined;

	constructor(public tagName: string, public nodeType = 1) {
		super();
	}

	get nodeName() { return this.tagName; }
	get ownerDocument() { return hostDocument; }

	appendChild(child: HostNode) { this.insertBefore(child, null); }
	insertBefore(child: HostNode, before: HostNode | null) {
		child.parentNode?.removeChild(child);
		const index = before ? this.children.indexOf(before) : this.children.length;
		this.children.splice(index, 0, child);
		child.parentNode = this;
	}
	removeChild(child: HostNode) {
		const idx = this.children.indexOf(child);
		if (idx !== -1) this.children.splice(idx, 1);
		child.parentNode = null;
		if (hostDocument.activeElement && child.contains(hostDocument.activeElement)) {
			hostDocument.activeElement = body;
		}
	}
	contains(other: HostNode | null): boolean {
		for (let node: HostNode | null = other; node; node = node.parentNode) {
			if (node === this) return true;
		}
		return false;
	}
	setAttribute(name: string, value: string) { this.attributes.set(name, value); }
	removeAttribute(name: string) { this.attributes.delete(name); }
	setAttributeNS(_namespace: string, name: string, value: string) {
		this.setAttribute(name, value);
	}

	closest(selector: string) {
		const attribute = selector.slice(1, -1);
		for (let node: HostNode | null = this; node; node = node.parentNode) {
			if (node.attributes.has(attribute)) return node;
		}
		return null;
	}
	setPointerCapture(id: number) { this.capturedPointer = id; }
	hasPointerCapture(id: number) { return this.capturedPointer === id; }
	releasePointerCapture(id: number) {
		if (this.hasPointerCapture(id)) this.capturedPointer = undefined;
	}

	find(attribute: string, value?: string): HostNode | undefined {
		const actual = this.attributes.get(attribute);
		if (actual !== undefined && (value === undefined || value === actual)) return this;
		for (const child of this.children) {
			const match = child.find(attribute, value);
			if (match) return match;
		}
	}
}

const body = new HostNode("BODY");
const hostDocument = Object.assign(new HostNode("#document", 9), {
	body,
	activeElement: body as HostNode | null,
	createElement: (name: string) => new HostNode(name.toUpperCase()),
	createElementNS: (namespace: string, name: string) =>
		Object.assign(new HostNode(name), { namespaceURI: namespace }),
	createTextNode: (text: string) =>
		Object.assign(new HostNode("#text", 3), { textContent: text }),
});

let tick = 0;
let nextTimer = 0;
const timers = new Map<number, { deadline: number; callback: () => void }>();
function startTimer(callback: () => void, delay: number) {
	const id = ++nextTimer;
	timers.set(id, { deadline: tick + delay, callback });
	return id;
}

function clearTimer(id: number) {
	timers.delete(id);
}

function advance(delay: number) {
	const end = tick + delay;
	for (const [id, timer] of [...timers].sort(([, a], [, b]) => a.deadline - b.deadline)) {
		if (timer.deadline > end) break;
		if (!timers.delete(id)) continue;
		tick = timer.deadline;
		act(timer.callback);
	}
	tick = end;
}

const environment = {
	document: hostDocument,
	window: { document: hostDocument, setTimeout: startTimer, HTMLIFrameElement: class {} },
	setTimeout: startTimer,
	clearTimeout: clearTimer,
	Node: HostNode,
	getComputedStyle: () => ({ paddingLeft: "0", paddingRight: "0" }),
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	requestAnimationFrame: () => 1,
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
};

const roots: ReturnType<typeof createRoot>[] = [];
let restoreGlobals: () => void;

beforeEach(() => {
	tick = 0;
	timers.clear();
	hostDocument.activeElement = body;
	const descriptors = Object.entries(environment).map(([key, value]) => {
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		return [key, previous] as const;
	});
	restoreGlobals = () => {
		for (const [key, previous] of descriptors) {
			if (previous) Object.defineProperty(globalThis, key, previous);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	kinetic.clear();
});

afterEach(() => {
	act(() => {
		for (const root of roots.splice(0)) root.unmount();
	});
	kinetic.clear();
	restoreGlobals();
});

function mount(props: Parameters<typeof Toaster>[0] = {}) {
	const root = createRoot(new HostNode("DIV") as unknown as HTMLElement);
	roots.push(root);
	act(() => root.render(createElement(Toaster, { theme: "light", maxAge: null, ...props })));
	return root;
}

function unmount(root: ReturnType<typeof createRoot>) {
	act(() => root.unmount());
	roots.splice(roots.indexOf(root), 1);
}

function deferred() {
	const { promise, resolve } = Promise.withResolvers<void>();
	return { promise, resolve: () => resolve() };
}

const promiseOptions = {
	loading: { id: "upload", title: "Uploading" },
	success: { title: "Uploaded", duration: null },
	error: { title: "Upload failed", duration: null },
};

test("a child effect can publish a toast while the Toaster mounts", () => {
	function Child() {
		useEffect(() => {
			kinetic.show({ title: "From child", duration: null });
		}, []);
		return null;
	}
	mount({ children: createElement(Child) });
	expect(body.find("data-kinetic-toast")).toBeDefined();
});

test("a zero offset overrides both viewport edges", () => {
	kinetic.show({ duration: null });
	mount({ offset: 0 });
	const viewport = body.find("data-kinetic-viewport");
	expect(viewport?.style.top).toBe("0px");
	expect(viewport?.style.right).toBe("0px");
});

test("unmounting Toasters out of order restores the remaining defaults", () => {
	const first = mount({ position: "bottom-left", options: { title: "First" } });
	const second = mount({ position: "bottom-left", options: { title: "Second" } });
	unmount(first);
	act(() => { kinetic.show({ duration: null }); });
	expect(body.find("data-kinetic-viewport")?.attributes.get("data-position")).toBe("bottom-left");
	expect(body.find("data-kinetic-title")?.textContent).toBe("Second");

	unmount(second);
	kinetic.show({ id: "default", duration: null });
	expect(snapshot().find((toast) => toast.id === "default")?.title).toBeUndefined();
});

test("promise settlement leaves a dismissed loading toast exiting", async () => {
	const task = deferred();
	const result = kinetic.promise(task.promise, promiseOptions);
	kinetic.dismiss("upload");
	task.resolve();
	await result;
	expect(snapshot()).toMatchObject([{ title: "Uploading", exiting: true }]);
});

test("promise settlement preserves a toast that reused the id", async () => {
	const task = deferred();
	const result = kinetic.promise(task.promise, promiseOptions);
	kinetic.info({ id: "upload", title: "New notification" });
	task.resolve();
	await result;
	expect(snapshot()).toMatchObject([{ title: "New notification", state: "info" }]);
});

test("a synchronous promise factory throw changes the toast to error", () => {
	const error = new Error("Upload failed");
	expect(() => kinetic.promise(() => { throw error; }, promiseOptions)).toThrow(error);
	expect(snapshot()).toMatchObject([{ title: "Upload failed", state: "error" }]);
});

test("a promise uses its loading position when no outer position is provided", async () => {
	const task = deferred();
	const result = kinetic.promise(task.promise, {
		...promiseOptions,
		loading: { ...promiseOptions.loading, position: "bottom-left" },
	});
	expect(snapshot()).toMatchObject([{ position: "bottom-left" }]);
	task.resolve();
	await result;
	expect(snapshot()).toMatchObject([{ position: "bottom-left" }]);
});

test("an inverted autopilot window schedules neither delay", () => {
	kinetic.show({ duration: 100, autopilot: { expand: 150, collapse: 30 } });
	expect(snapshot()).toMatchObject([{
		autoExpandDelayMs: undefined,
		autoCollapseDelayMs: undefined,
	}]);
});

test("a subscriber added during emission waits until the next update", () => {
	const calls: string[] = [];
	let unsubscribeLate: (() => void) | undefined;
	const unsubscribe = subscribe(() => {
		calls.push("early");
		unsubscribeLate ??= subscribe(() => { calls.push("late"); });
	});
	try {
		kinetic.show({ title: "First" });
		expect(calls).toEqual(["early"]);
		kinetic.show({ title: "Second" });
		expect(calls).toEqual(["early", "early", "late"]);
	} finally {
		unsubscribe();
		unsubscribeLate?.();
	}
});

test("a nested update supersedes the outer notification", () => {
	const calls: (string | undefined)[] = [];
	const unsubscribeFirst = subscribe(() => {
		if (snapshot().length === 1) kinetic.show({ title: "Nested" });
	});
	const unsubscribeSecond = subscribe(() => {
		calls.push(snapshot().at(-1)?.title);
	});
	try {
		kinetic.show({ title: "Outer" });
		expect(calls).toEqual(["Nested"]);
	} finally {
		unsubscribeFirst();
		unsubscribeSecond();
	}
});

function dispatch(
	target: HostNode,
	type: string,
	fields: Record<string, unknown> = {},
	listener = body,
) {
	if (type === "focusin") hostDocument.activeElement = target;
	if (type === "focusout") hostDocument.activeElement = body;
	const event = new Event(type, { bubbles: true, cancelable: true });
	for (const [key, value] of Object.entries({ target, ...fields })) {
		Object.defineProperty(event, key, { value });
	}
	act(() => { listener.dispatchEvent(event); });
}

test("duration timers resume when the hovered toast is removed", () => {
	kinetic.show({ id: "temporary", duration: null, position: "top-left" });
	kinetic.show({ id: "timed", duration: 100 });
	mount();

	const hovered = body.find("data-position", "top-left")!.find("data-kinetic-toast")!;
	dispatch(hovered, "mouseover");
	act(() => kinetic.clear("top-left"));
	advance(100);
	expect(snapshot()).toMatchObject([{ id: "timed", exiting: true }]);
});

test("duration timers stay paused until the last hover ends", () => {
	kinetic.show({ id: "left", duration: 100, position: "top-left" });
	kinetic.show({ id: "right", duration: 100 });
	mount();
	const left = body.find("data-position", "top-left")!.find("data-kinetic-toast")!;
	const right = body.find("data-position", "top-right")!.find("data-kinetic-toast")!;
	dispatch(left, "mouseover");
	dispatch(right, "mouseover");
	dispatch(left, "mouseout");
	advance(100);
	expect(snapshot()).toHaveLength(2);
	expect(snapshot().some((toast) => toast.exiting)).toBe(false);

	dispatch(right, "mouseout");
	advance(100);
	expect(snapshot().every((toast) => toast.exiting)).toBe(true);
});

test("a hovered navigation viewport expands the selected toast and keeps timers paused", () => {
	kinetic.show({ id: "old", title: "Old", description: "Old details", duration: 1000, autopilot: false });
	kinetic.show({ id: "new", title: "New", description: "New details", duration: 1000, autopilot: false });
	mount({ navigation: true });
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	advance(SWAP_COLLAPSE_MS);
	expect(toast.attributes.get("data-expanded")).toBe("true");
	expect(toast.find("data-layer", "current")?.find("data-kinetic-title")?.textContent).toBe("Old");

	dispatch(toast, "mouseout");
	advance(1000);
	expect(snapshot().every((item) => item.exiting)).toBe(true);
});

test("navigation skips a dismissed selection and forgets it when its id returns", () => {
	kinetic.show({ id: "old", title: "Old", duration: null });
	kinetic.show({ id: "new", title: "New", duration: null });
	mount({ navigation: true });
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	act(() => kinetic.dismiss("old"));
	expect(toast.find("data-layer", "current")?.find("data-kinetic-title")?.textContent).toBe("New");

	act(() => {
		kinetic.show({ id: "old", title: "Returned", duration: null });
		kinetic.show({ id: "latest", title: "Latest", duration: null });
	});
	expect(toast.find("data-layer", "current")?.find("data-kinetic-title")?.textContent).toBe("Latest");
});

test("autopilot cannot collapse a toast while its pointer remains over it", () => {
	kinetic.show({
		description: "Details",
		duration: 1000,
		autopilot: { expand: 10, collapse: 50 },
	});
	mount();
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	advance(50);
	expect(toast.attributes.get("data-expanded")).toBe("true");
});

test("a swipe cannot dismiss the replacement in a navigation viewport", () => {
	kinetic.show({ id: "old", duration: null });
	kinetic.show({ id: "new", duration: null });
	mount({ navigation: true });
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "pointerdown", { pointerId: 1, clientY: 0 });
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	dispatch(toast, "pointerup", { pointerId: 1, clientY: 50 }, toast);
	expect(snapshot().some((item) => item.exiting)).toBe(false);
});

test("blur leaves the controls visible while the pointer is still over the toast", () => {
	kinetic.show({ duration: null });
	mount({ closeButton: true });
	const toast = body.find("data-kinetic-toast")!;
	const close = toast.find("data-kinetic-close")!;
	dispatch(toast, "mouseover");
	dispatch(close, "focusin");
	dispatch(close, "focusout");
	expect(toast.attributes.get("data-hovered")).toBe("true");
});

test("unmount cancels the pending swap timer", () => {
	kinetic.show({ id: "old", description: "Old details", duration: null, autopilot: false });
	kinetic.show({ id: "new", description: "New details", duration: null, autopilot: false });
	const root = mount({ navigation: true });
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	expect(timers.size).toBe(1);
	unmount(root);
	expect(timers.size).toBe(0);
});

test("a second pointer cannot end another pointer's swipe", () => {
	kinetic.show({ duration: null });
	mount();
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "pointerdown", { pointerId: 1, clientY: 0 });
	dispatch(toast, "pointerup", { pointerId: 2, clientY: 50 }, toast);
	expect(snapshot()[0].exiting).toBeUndefined();

	dispatch(toast, "pointerup", { pointerId: 1, clientY: 50 }, toast);
	expect(snapshot()[0].exiting).toBe(true);
});

test("setting only autopilot.expand above default collapse keeps auto-expand until duration", () => {
	kinetic.show({
		id: "long-expand",
		duration: 20000,
		autopilot: { expand: 5000 },
	});
	expect(snapshot()).toMatchObject([
		{ id: "long-expand", autoExpandDelayMs: 5000, autoCollapseDelayMs: 20000 },
	]);
});

test("updating a promise toast with loading progress preserves promise settlement", async () => {
	const task = deferred();
	const result = kinetic.promise(task.promise, promiseOptions);
	kinetic.show({ id: "upload", type: "loading", title: "50%", duration: null });
	expect(snapshot()).toMatchObject([{ id: "upload", state: "loading", title: "50%" }]);
	task.resolve();
	await result;
	expect(snapshot()).toMatchObject([{ id: "upload", state: "success", title: "Uploaded" }]);
});

test("a replacement toast arriving during a navigation viewport exit stays paused under the pointer", () => {
	kinetic.show({ id: "only", duration: 200 });
	mount({ navigation: true, closeButton: true });
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	dispatch(toast.find("data-kinetic-close")!, "click");
	act(() => {
		kinetic.show({ id: "replacement", duration: 200 });
	});
	advance(300);
	expect(snapshot().find((t) => t.id === "replacement")?.exiting).toBeUndefined();
});

test("moving a hovered toast to a new position releases the old position hover lock", () => {
	kinetic.show({ id: "mover", position: "top-left", duration: null });
	kinetic.show({ id: "timed", position: "top-right", duration: 100 });
	mount();
	const mover = body.find("data-position", "top-left")!.find("data-kinetic-toast")!;
	dispatch(mover, "mouseover");
	act(() => {
		kinetic.show({ id: "mover", position: "bottom-left", duration: null });
	});
	advance(100);
	expect(snapshot().find((t) => t.id === "timed")?.exiting).toBe(true);
});

test("unmounting a focused button inside a toast clears stale focus state", () => {
	kinetic.show({
		id: "action-toast",
		title: "With action",
		description: "Click me",
		duration: null,
		button: { title: "Go", onClick: () => {} },
	});
	mount({ navigation: true });
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	dispatch(toast.find("data-kinetic-button")!, "focusin");
	act(() => {
		kinetic.show({ id: "plain-toast", title: "Plain", duration: null });
	});
	advance(SWAP_COLLAPSE_MS);
	dispatch(toast, "mouseout");
	expect(toast.attributes.get("data-hovered")).toBe("false");
});

test("navigating back to the original hovered toast within swap collapse re-expands it", () => {
	kinetic.show({ id: "a", title: "A", description: "Desc A", duration: null, autopilot: false });
	kinetic.show({ id: "b", title: "B", description: "Desc B", duration: null, autopilot: false });
	mount({ navigation: true });
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	expect(toast.attributes.get("data-expanded")).toBe("true");
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	// Before SWAP_COLLAPSE_MS elapses, click Next back to B
	dispatch(toast.find("aria-label", "Next notification")!, "click");
	expect(toast.attributes.get("data-expanded")).toBe("true");
});

test("re-creating a hovered toast with the same id during exit keeps duration paused under the pointer", () => {
	kinetic.show({ id: "save", duration: 1000 });
	mount({ closeButton: true });
	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	dispatch(toast.find("data-kinetic-close")!, "click");
	advance(300);

	act(() => {
		kinetic.show({ id: "save", duration: 1000 });
	});
	advance(1000);
	expect(snapshot().find((t) => t.id === "save")?.exiting).toBeUndefined();
});

test("unmounting the Previous nav button while keyboard-focused clears stale focus state", () => {
	kinetic.show({ id: "a", title: "A", duration: null });
	kinetic.show({ id: "b", title: "B", duration: null });
	mount({ navigation: true, closeButton: true });
	const toast = body.find("data-kinetic-toast")!;
	const prevBtn = toast.find("aria-label", "Previous notification")!;
	dispatch(prevBtn, "focusin");
	expect(toast.attributes.get("data-hovered")).toBe("true");

	act(() => kinetic.dismiss("a"));
	expect(toast.attributes.get("data-hovered")).toBe("false");
});

test("close-all batches dismissPosition into one exit timer and preserves same-id replacements", () => {
	for (let i = 0; i < 6; i++) {
		kinetic.show({ id: `batch-${i}`, title: `Toast ${i}`, duration: null, maxAge: null });
	}
	mount({ navigation: true, closeButton: true });

	const timersBefore = nextTimer;
	dispatch(body.find("data-kinetic-close")!, "click");
	expect(nextTimer - timersBefore).toBe(1);
	expect(body.find("data-kinetic-toast")?.attributes.get("data-exiting")).toBe("true");

	act(() => {
		kinetic.show({ id: "batch-0", title: "Fresh", duration: null, maxAge: null });
	});
	advance(600);
	const remaining = body.find("data-kinetic-toast");
	expect(remaining?.attributes.get("data-exiting")).toBe("false");
	expect(remaining?.find("data-kinetic-title")?.textContent).toBe("Fresh");
	expect(remaining?.find("aria-label", "Previous notification")).toBeUndefined();
});

test("navigation clicks keep SVG filter id stable and do not rebuild maxAge timers", () => {
	for (let i = 0; i < 5; i++) {
		kinetic.show({ id: `nav-${i}`, title: `Nav ${i}`, duration: null, maxAge: 10000 });
	}
	mount({ navigation: true, closeButton: true });

	const toast = body.find("data-kinetic-toast")!;
	const initialFilterId = body.find("id")?.attributes.get("id");
	expect(initialFilterId).toMatch(/^kinetic-gooey-/);

	dispatch(toast, "mouseover");
	const timersBeforeNav = nextTimer;
	dispatch(body.find("aria-label", "Previous notification")!, "click");
	dispatch(body.find("aria-label", "Previous notification")!, "click");
	dispatch(body.find("aria-label", "Next notification")!, "click");

	expect(body.find("id")?.attributes.get("id")).toBe(initialFilterId);
	expect(nextTimer - timersBeforeNav).toBe(3);
});

test("no-op kinetic.clear does not recreate timers or emit redundant updates", () => {
	kinetic.show({ id: "keep", title: "Keep", position: "top-right", duration: null, maxAge: 10000 });
	mount();

	const timersBefore = nextTimer;
	act(() => {
		kinetic.clear("bottom-left");
	});
	expect(nextTimer).toBe(timersBefore);
	expect(body.find("data-kinetic-title")?.textContent).toBe("Keep");

	act(() => {
		kinetic.clear();
	});
	const timersAfterClear = nextTimer;
	act(() => {
		kinetic.clear();
	});
	expect(nextTimer).toBe(timersAfterClear);
	expect(body.find("data-kinetic-toast")).toBeUndefined();
});

test("swipe drag toggles data-swiping on pointermove and clears on release", () => {
	kinetic.show({ id: "swipe-a", title: "A", duration: null });
	mount();

	const toast = body.find("data-kinetic-toast")!;
	const down = Object.assign(new Event("pointerdown", { bubbles: true, cancelable: true }), {
		pointerId: 1,
		clientY: 100,
	});
	Object.defineProperty(down, "target", { value: toast });
	act(() => {
		body.dispatchEvent(down);
	});
	expect(toast.attributes.has("data-swiping")).toBe(false);

	const move = Object.assign(new Event("pointermove", { bubbles: true, cancelable: true }), {
		pointerId: 1,
		clientY: 112,
	});
	act(() => {
		toast.dispatchEvent(move);
	});
	expect(toast.attributes.get("data-swiping")).toBe("true");

	const up = Object.assign(new Event("pointerup", { bubbles: true, cancelable: true }), {
		pointerId: 1,
		clientY: 112,
	});
	act(() => {
		toast.dispatchEvent(up);
	});
	expect(toast.attributes.has("data-swiping")).toBe(false);
});

test("StrictMode effect replay keeps pill and content ResizeObservers attached", () => {
	const observed = new Set<HostNode>();
	const origRO = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.defineProperty(globalThis, "ResizeObserver", {
		configurable: true,
		value: class {
			private local = new Set<HostNode>();
			observe(el: unknown) {
				const node = el as HostNode;
				this.local.add(node);
				observed.add(node);
			}
			unobserve(el: unknown) {
				const node = el as HostNode;
				this.local.delete(node);
				observed.delete(node);
			}
			disconnect() {
				for (const node of this.local) observed.delete(node);
				this.local.clear();
			}
		},
	});

	try {
		kinetic.show({ id: "strict-ro", title: "Strict", description: "Body", duration: null });
		const root = createRoot(new HostNode("DIV") as unknown as HTMLElement);
		roots.push(root);
		act(() => {
			root.render(
				createElement(StrictMode, null, createElement(Toaster, { theme: "light", maxAge: null })),
			);
		});

		const inner = body.find("data-kinetic-header-inner")!;
		const desc = body.find("data-kinetic-description")!;
		expect(observed.has(inner)).toBe(true);
		expect(observed.has(desc)).toBe(true);
	} finally {
		if (origRO) Object.defineProperty(globalThis, "ResizeObserver", origRO);
	}
});

test("explicit duration: undefined inherits Toaster default duration for both autopilot and dismissal", () => {
	mount({ options: { duration: 1000 } });
	act(() => {
		kinetic.success({ id: "inherit-dur", title: "Saved", description: "Body", duration: undefined });
	});
	advance(1000);
	expect(body.find("data-kinetic-toast")?.attributes.get("data-exiting")).toBe("true");
});
