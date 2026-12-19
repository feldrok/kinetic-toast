import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Kinetic } from "../src/kinetic";
import type * as ToastModule from "../src/toast";

interface ToastSnapshotItem {
	id: string;
	instanceId: string;
	title?: string;
	state?: string;
	position?: string;
	exiting?: boolean;
	duration?: number | null;
	autoExpandDelayMs?: number;
	autoCollapseDelayMs?: number;
}

interface InternalStore {
	getSnapshot: () => readonly ToastSnapshotItem[];
}

// Expose the module-internal store only in tests so src/toast.tsx keeps its minimal exports.
const toastModuleUrl = new URL("../src/toast.tsx", import.meta.url);
const {
	outputs: [bundledToast],
} = await Bun.build({
	entrypoints: [toastModuleUrl.pathname],
	packages: "external",
	plugins: [
		{
			name: "expose-toast-store-for-tests",
			setup(build) {
				build.onLoad({ filter: /[/\\]src[/\\]toast\.tsx$/ }, async ({ path }) => ({
					contents: `${await Bun.file(path).text()}\nexport { store };\n`,
					loader: "tsx",
				}));
			},
		},
	],
});

const moduleCode = (await bundledToast.text()).replace(
	/^(import .+ from )"([^"]+)";$/gm,
	(_, prefix, specifier) =>
		`${prefix}${JSON.stringify(Bun.resolveSync(specifier, import.meta.dir))};`,
);

const { kinetic, Toaster, store } = (await import(
	`data:text/javascript;base64,${Buffer.from(moduleCode).toString("base64")}`
)) as typeof ToastModule & { store: InternalStore };

const snapshot = () => store.getSnapshot();

// Minimal DOM host allowing React's real client renderer to exercise Toaster and Kinetic
// without adding browser or DOM dependencies to package.json.
class HostNode extends EventTarget {
	children: HostNode[] = [];
	parentNode: HostNode | null = null;
	attributes = new Map<string, string>();
	style: {
		top?: string;
		right?: string;
		bottom?: string;
		left?: string;
		transform?: string;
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

	constructor(
		public tagName: string,
		public nodeType = 1,
	) {
		super();
	}

	get nodeName() {
		return this.tagName;
	}
	get ownerDocument() {
		return hostDocument;
	}

	appendChild(child: HostNode) {
		this.insertBefore(child, null);
	}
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
	setAttribute(name: string, value: string) {
		this.attributes.set(name, value);
	}
	removeAttribute(name: string) {
		this.attributes.delete(name);
	}
	setAttributeNS(_namespace: string, name: string, value: string) {
		this.setAttribute(name, value);
	}
	contains(other: HostNode | null): boolean {
		for (let node: HostNode | null = other; node; node = node.parentNode) {
			if (node === this) return true;
		}
		return false;
	}
	closest(selector: string) {
		const attribute = selector.slice(1, -1);
		for (let node: HostNode | null = this; node; node = node.parentNode) {
			if (node.attributes.has(attribute)) return node;
		}
		return null;
	}
	setPointerCapture(id: number) {
		this.capturedPointer = id;
	}
	hasPointerCapture(id: number) {
		return this.capturedPointer === id;
	}
	releasePointerCapture(id: number) {
		if (this.hasPointerCapture(id)) this.capturedPointer = undefined;
	}
	find(attribute: string, value?: string): HostNode | undefined {
		const actual = this.attributes.get(attribute);
		if (actual !== undefined && (value === undefined || value === actual)) {
			return this;
		}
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
	for (;;) {
		const next = [...timers.entries()]
			.sort(([, a], [, b]) => a.deadline - b.deadline)
			.find(([, timer]) => timer.deadline <= end);
		if (!next) break;
		const [id, timer] = next;
		if (!timers.delete(id)) continue;
		tick = timer.deadline;
		act(timer.callback);
	}
	tick = end;
}

const environment = {
	document: hostDocument,
	window: {
		document: hostDocument,
		setTimeout: startTimer,
		matchMedia: () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
		}),
		HTMLIFrameElement: class {},
	},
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
	act(() =>
		root.render(
			createElement(Toaster, { theme: "light", maxAge: null, ...props }),
		),
	);
	return root;
}

function unmount(root: ReturnType<typeof createRoot>) {
	act(() => root.unmount());
	const index = roots.indexOf(root);
	if (index !== -1) roots.splice(index, 1);
}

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
	act(() => {
		listener.dispatchEvent(event);
	});
}

test("hover-pause timers resume when the hovered toast is dismissed and unmounts", () => {
	kinetic.show({ id: "hovered", duration: 200 });
	mount({ closeButton: true });

	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	dispatch(toast.find("data-kinetic-close")!, "click");
	advance(700);
	expect(snapshot()).toHaveLength(0);

	act(() => {
		kinetic.show({ id: "next", duration: 200 });
	});
	advance(200);
	expect(snapshot()).toMatchObject([{ id: "next", exiting: true }]);
});

test("dismissing a hovered non-latest toast restores activeId so remaining toasts can expand", () => {
	kinetic.show({
		id: "older",
		description: "Older",
		duration: null,
		position: "top-left",
	});
	kinetic.show({
		id: "newer",
		description: "Newer",
		duration: 1000,
		autopilot: { expand: 10, collapse: 500 },
		position: "top-right",
	});
	mount();

	const older = body.find("data-position", "top-left")!.find("data-kinetic-toast")!;
	const newer = body.find("data-position", "top-right")!.find("data-kinetic-toast")!;
	dispatch(older, "mouseover");
	expect(newer.attributes.get("data-expanded")).toBe("false");

	act(() => kinetic.dismiss("older"));
	advance(20);
	expect(newer.attributes.get("data-expanded")).toBe("true");
});

test("overlapping hover transitions keep timers paused until the last hover ends", () => {
	kinetic.show({ id: "left", duration: 100, position: "top-left" });
	kinetic.show({ id: "right", duration: 100, position: "top-right" });
	mount();

	const left = body.find("data-position", "top-left")!.find("data-kinetic-toast")!;
	const right = body.find("data-position", "top-right")!.find("data-kinetic-toast")!;
	dispatch(left, "mouseover");
	dispatch(right, "mouseover");
	dispatch(left, "mouseout");
	advance(100);
	expect(snapshot().some((t) => t.exiting)).toBe(false);

	dispatch(right, "mouseout");
	advance(100);
	expect(snapshot().every((t) => t.exiting)).toBe(true);
});

test("hovering a navigation viewport and clicking previous keeps the toast expanded and timers paused", () => {
	kinetic.show({
		id: "old",
		title: "Old",
		description: "Old details",
		duration: 500,
		autopilot: false,
	});
	kinetic.show({
		id: "new",
		title: "New",
		description: "New details",
		duration: 500,
		autopilot: false,
	});
	mount({ navigation: true });

	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	expect(toast.attributes.get("data-expanded")).toBe("true");
	expect(toast.find("data-layer", "current")?.find("data-kinetic-title")?.textContent).toBe("Old");

	// A background arrival while hovering the selected older toast must not collapse it.
	act(() => {
		kinetic.show({ id: "third", title: "Third", description: "Third details", duration: 500 });
	});
	expect(toast.attributes.get("data-expanded")).toBe("true");
	expect(toast.find("data-layer", "current")?.find("data-kinetic-title")?.textContent).toBe("Old");

	dispatch(toast, "mouseout");
	advance(500);
	expect(snapshot().every((t) => t.exiting)).toBe(true);
});

test("navigation skips a dismissed selected toast immediately and prunes its stale id", () => {
	kinetic.show({ id: "t1", title: "First", duration: null });
	kinetic.show({ id: "t2", title: "Second", duration: null });
	kinetic.show({ id: "t3", title: "Third", duration: null });
	mount({ navigation: true });

	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	expect(toast.find("data-layer", "current")?.find("data-kinetic-title")?.textContent).toBe("First");

	act(() => kinetic.dismiss("t1"));
	expect(toast.attributes.get("data-exiting")).toBe("false");
	expect(toast.find("data-layer", "current")?.find("data-kinetic-title")?.textContent).toBe("Third");
	expect(toast.find("aria-label", "Previous notification")).toBeDefined();

	advance(700);
	act(() => {
		kinetic.show({ id: "t1", title: "Recreated", duration: null });
		kinetic.show({ id: "t4", title: "Fourth", duration: null });
	});
	expect(toast.find("data-layer", "current")?.find("data-kinetic-title")?.textContent).toBe("Fourth");
});

test("settling a promise does not resurrect a dismissed exiting toast", async () => {
	const { promise, resolve } = Promise.withResolvers<string>();
	const tracked = kinetic.promise(promise, {
		loading: { id: "upload", title: "Uploading" },
		success: { title: "Uploaded" },
		error: { title: "Failed" },
	});

	kinetic.dismiss("upload");
	resolve("ok");
	await tracked;
	await Promise.resolve();

	expect(snapshot()).toMatchObject([{ id: "upload", state: "loading", exiting: true }]);
});

test("a stale promise settling does not overwrite a newer toast with the same id", async () => {
	const { promise, reject } = Promise.withResolvers<string>();
	const tracked = kinetic
		.promise(promise, {
			loading: { id: "sync", title: "Sync 1" },
			success: { title: "Sync 1 done" },
			error: { title: "Sync 1 failed" },
		})
		.catch(() => {});

	kinetic.info({ id: "sync", title: "Fresh status" });
	const currentInstance = snapshot().find((t) => t.id === "sync")?.instanceId;

	reject(new Error("old error"));
	await tracked;
	await Promise.resolve();

	expect(snapshot()).toMatchObject([
		{ id: "sync", instanceId: currentInstance, state: "info", title: "Fresh status" },
	]);
});

test("a synchronous throw from a promise factory updates the toast to error instead of stranding loading", () => {
	expect(() =>
		kinetic.promise(
			() => {
				throw new Error("sync boom");
			},
			{
				loading: { id: "sync-throw", title: "Loading" },
				success: { title: "Done" },
				error: (err) => ({ title: err instanceof Error ? err.message : "Failed" }),
			},
		),
	).toThrow("sync boom");

	const toast = snapshot().find((t) => t.id === "sync-throw");
	expect(toast?.state).toBe("error");
	expect(toast?.title).toBe("sync boom");
	expect(toast?.duration).not.toBeNull();
});

test("kinetic.promise preserves opts.loading.position when opts.position is omitted", () => {
	kinetic.promise(Promise.resolve("ok"), {
		loading: { id: "pos-loading", title: "Loading", position: "bottom-left" },
		success: { title: "Done" },
		error: { title: "Error" },
	});

	expect(snapshot()).toMatchObject([{ id: "pos-loading", position: "bottom-left" }]);
});

test("autopilot does not collapse a toast while hovered", () => {
	kinetic.show({
		description: "Details",
		duration: 1000,
		autopilot: { expand: 10, collapse: 50 },
	});
	mount();

	const toast = body.find("data-kinetic-toast")!;
	advance(10);
	expect(toast.attributes.get("data-expanded")).toBe("true");
	dispatch(toast, "mouseover");
	advance(100);
	expect(toast.attributes.get("data-expanded")).toBe("true");
});

test("switching an expanded toast to autopilot: false resets expansion when not hovered", () => {
	kinetic.show({
		id: "morph",
		description: "Expanded first",
		duration: 1000,
		autopilot: { expand: 10, collapse: 500 },
	});
	mount();

	const toast = body.find("data-kinetic-toast")!;
	advance(10);
	expect(toast.attributes.get("data-expanded")).toBe("true");

	act(() => {
		kinetic.show({
			id: "morph",
			description: "Autopilot disabled",
			duration: 1000,
			autopilot: false,
		});
	});
	expect(toast.attributes.get("data-expanded")).toBe("false");
});

test("hovering an exiting toast does not re-open it", () => {
	kinetic.show({
		id: "bye",
		description: "Goodbye",
		duration: null,
		autopilot: false,
	});
	mount();

	const toast = body.find("data-kinetic-toast")!;
	act(() => kinetic.dismiss("bye"));
	expect(toast.attributes.get("data-exiting")).toBe("true");

	dispatch(toast, "mouseover");
	expect(toast.attributes.get("data-expanded")).toBe("false");
});

test("pointer hover and keyboard focus track independently for right-cluster visibility", () => {
	kinetic.show({ duration: null });
	mount({ closeButton: true });

	const toast = body.find("data-kinetic-toast")!;
	const close = toast.find("data-kinetic-close")!;

	dispatch(toast, "mouseover");
	dispatch(close, "focusin");
	dispatch(close, "focusout");
	expect(toast.attributes.get("data-hovered")).toBe("true");

	dispatch(close, "focusin");
	dispatch(toast, "mouseout");
	expect(toast.attributes.get("data-hovered")).toBe("true");

	dispatch(close, "focusout");
	expect(toast.attributes.get("data-hovered")).toBe("false");
});

test("inverted or zero autopilot windows do not leave a toast stuck expanded", () => {
	kinetic.show({ id: "zero", description: "Zero", duration: 1000, autopilot: { expand: 0, collapse: 0 } });
	kinetic.show({ id: "inv", description: "Inverted", duration: 1000, autopilot: { expand: 150, collapse: 50 } });
	mount();

	advance(200);
	expect(snapshot()).toMatchObject([
		{ id: "zero", autoExpandDelayMs: undefined, autoCollapseDelayMs: undefined },
		{ id: "inv", autoExpandDelayMs: undefined, autoCollapseDelayMs: undefined },
	]);
	for (const toast of body.find("data-kinetic-viewport")!.children) {
		expect(toast.attributes.get("data-expanded")).toBe("false");
	}
});

test("a swipe started on one toast cannot dismiss a replacement toast or be ended by a second pointer", () => {
	kinetic.show({ id: "old", duration: null });
	kinetic.show({ id: "new", duration: null });
	mount({ navigation: true });

	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "pointerdown", { pointerId: 1, clientY: 0 });
	dispatch(toast.find("aria-label", "Previous notification")!, "click");
	dispatch(toast, "pointerup", { pointerId: 1, clientY: 50 }, toast);
	expect(snapshot().some((t) => t.exiting)).toBe(false);

	dispatch(toast, "pointerdown", { pointerId: 1, clientY: 0 });
	dispatch(toast, "pointerup", { pointerId: 2, clientY: 50 }, toast);
	expect(snapshot().some((t) => t.exiting)).toBe(false);

	dispatch(toast, "pointerup", { pointerId: 1, clientY: 50 }, toast);
	expect(snapshot().find((t) => t.id === "old")?.exiting).toBe(true);
});

test("out-of-order Toaster unmounts restore defaultPosition to top-right", () => {
	const first = mount({ position: "bottom-left", options: { title: "First" } });
	const second = mount({ position: "top-center", options: { title: "Second" } });

	unmount(first);
	act(() => {
		kinetic.show({ id: "after-first", duration: null });
	});
	expect(snapshot().find((t) => t.id === "after-first")).toMatchObject({
		position: "top-center",
		title: "Second",
	});

	unmount(second);
	kinetic.show({ id: "after-both", duration: null });
	const afterBoth = snapshot().find((t) => t.id === "after-both");
	expect(afterBoth?.position).toBe("top-right");
	expect(afterBoth?.title).toBeUndefined();
});

test("hovering a Kinetic toast with canExpand=false does not open it", () => {
	const container = new HostNode("DIV");
	body.appendChild(container);
	const root = createRoot(container as unknown as HTMLElement);
	roots.push(root);
	act(() =>
		root.render(
			createElement(Kinetic, {
				id: "locked",
				title: "Locked",
				description: "Should stay collapsed",
				canExpand: false,
			}),
		),
	);

	const toast = container.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover", {}, container);
	expect(toast.attributes.get("data-expanded")).toBe("false");
});

test("explicit zero offsets are preserved on viewport styles", () => {
	kinetic.show({ duration: null });
	mount({ offset: 0 });

	const viewport = body.find("data-kinetic-viewport")!;
	expect(viewport.style.top).toBe("0px");
	expect(viewport.style.right).toBe("0px");
});

test("setting only autopilot.expand above default collapse still auto-expands until duration", () => {
	kinetic.show({
		id: "long-expand",
		description: "Expand late",
		duration: 20000,
		autopilot: { expand: 5000 },
	});
	expect(snapshot()).toMatchObject([
		{ id: "long-expand", autoExpandDelayMs: 5000, autoCollapseDelayMs: 20000 },
	]);
});

test("updating a promise toast with a loading progress update keeps promise ownership", async () => {
	const { promise, resolve } = Promise.withResolvers<string>();
	const tracked = kinetic.promise(promise, {
		loading: { id: "upload", title: "0%" },
		success: { title: "100%" },
		error: { title: "Failed" },
	});

	kinetic.show({ id: "upload", type: "loading", title: "50%", duration: null });
	expect(snapshot()).toMatchObject([{ id: "upload", state: "loading", title: "50%" }]);

	resolve("done");
	await tracked;
	await Promise.resolve();
	expect(snapshot()).toMatchObject([{ id: "upload", state: "success", title: "100%" }]);
});

test("re-rendering an earlier Toaster with new inline options does not override a newer Toaster", () => {
	const first = mount({ position: "bottom-left", options: { title: "First" } });
	const second = mount({ position: "top-center", options: { title: "Second" } });

	act(() =>
		first.render(
			createElement(Toaster, {
				theme: "light",
				maxAge: null,
				position: "bottom-left",
				options: { title: "First re-rendered" },
			}),
		),
	);

	act(() => {
		kinetic.show({ id: "after-rerender", duration: null });
	});
	expect(snapshot().find((t) => t.id === "after-rerender")).toMatchObject({
		position: "top-center",
		title: "Second",
	});

	unmount(second);
	act(() => {
		kinetic.show({ id: "after-second-unmount", duration: null });
	});
	expect(snapshot().find((t) => t.id === "after-second-unmount")).toMatchObject({
		position: "bottom-left",
		title: "First re-rendered",
	});
});

test("replacement toast arriving during a navigation viewport exit stays paused under the pointer", () => {
	kinetic.show({ id: "only", duration: 200 });
	mount({ navigation: true, closeButton: true });

	const toast = body.find("data-kinetic-toast")!;
	dispatch(toast, "mouseover");
	dispatch(toast.find("data-kinetic-close")!, "click");

	// Arrive before the 600ms exit finishes while the viewport DOM node is still hovered.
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
	const actionBtn = toast.find("data-kinetic-button")!;
	dispatch(actionBtn, "focusin");

	act(() => {
		kinetic.show({ id: "plain-toast", title: "Plain", duration: null });
	});
	dispatch(toast, "mouseout");
	expect(toast.attributes.get("data-hovered")).toBe("false");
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
	expect(snapshot().every((t) => t.exiting === true)).toBe(true);

	// Re-create one toast with the same id before exit finishes.
	act(() => {
		kinetic.show({ id: "batch-0", title: "Fresh", duration: null, maxAge: null });
	});
	advance(600);
	expect(snapshot().map((t) => ({ id: t.id, title: t.title, exiting: t.exiting }))).toEqual([
		{ id: "batch-0", title: "Fresh", exiting: undefined },
	]);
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
	// Only the 3 header crossfade exit timers should be created, not 3 * 5 maxAge rebuilds.
	expect(nextTimer - timersBeforeNav).toBe(3);
});

test("no-op kinetic.clear does not recreate timers or emit redundant updates", () => {
	kinetic.show({ id: "keep", position: "top-right", duration: null, maxAge: 10000 });
	mount();

	const timersBefore = nextTimer;
	act(() => {
		kinetic.clear("bottom-left");
	});
	expect(nextTimer).toBe(timersBefore);
	expect(snapshot().map((t) => t.id)).toEqual(["keep"]);

	act(() => {
		kinetic.clear();
	});
	const timersAfterClear = nextTimer;
	act(() => {
		kinetic.clear();
	});
	expect(nextTimer).toBe(timersAfterClear);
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
	const item = snapshot().find((t) => t.id === "inherit-dur");
	expect(item?.duration).toBe(1000);
	expect(item?.autoCollapseDelayMs).toBe(1000);

	advance(1000);
	expect(snapshot().find((t) => t.id === "inherit-dur")?.exiting).toBe(true);
});
