import {
	type CSSProperties,
	type MouseEventHandler,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
	AUTO_COLLAPSE_DELAY,
	AUTO_EXPAND_DELAY,
	DEFAULT_MAX_AGE,
	DEFAULT_TOAST_DURATION,
	EXIT_DURATION,
} from "./constants";
import { Kinetic } from "./kinetic";
import type { KineticOptions, KineticPosition, KineticState } from "./types";

const pillAlign = (pos: KineticPosition) =>
	pos.includes("right") ? "right" : pos.includes("center") ? "center" : "left";
const expandDir = (pos: KineticPosition) =>
	pos.startsWith("top") ? ("bottom" as const) : ("top" as const);

/* ---------------------------------- Types --------------------------------- */

interface InternalKineticOptions extends KineticOptions {
	state?: KineticState;
}

interface KineticItem extends InternalKineticOptions {
	id: string;
	instanceId: string;
	promiseToken?: string;
	exiting?: boolean;
	autoExpandDelayMs?: number;
	autoCollapseDelayMs?: number;
	/**
	 * Wall-clock timestamp when this toast (or its current instance, after a
	 * `kinetic.success({ id })` style update) was placed in the store. Used
	 * by the Toaster to enforce `maxAge` independently of hover-pause.
	 */
	createdAt: number;
}

const viewportKey = (position: KineticPosition) => `viewport:${position}`;
const toastHoverKey = (position: KineticPosition, id: string) =>
	`${position}:${id}`;

const selectedToast = (items: KineticItem[], id: string | undefined) =>
	items.find((toast) => toast.id === id) ?? items[items.length - 1];

type KineticOffsetValue = number | string;
type KineticOffsetConfig = Partial<
	Record<"top" | "right" | "bottom" | "left", KineticOffsetValue>
>;

export interface KineticToasterProps {
	children?: ReactNode;
	position?: KineticPosition;
	offset?: KineticOffsetValue | KineticOffsetConfig;
	options?: Partial<KineticOptions>;
	theme?: "light" | "dark" | "system";
	closeButton?: boolean;
	navigation?: boolean;
	/**
	 * Default wall-clock cap on how long any toast in this Toaster stays in
	 * the navigation history. Defaults to 60s. Independent of `duration`
	 * and ignores hover-pause so old toasts age out even while you're
	 * navigating with `<` `>`. Per-toast `maxAge` overrides this; pass
	 * `null` to disable globally.
	 */
	maxAge?: number | null;
	/**
	 * Inline style applied to every viewport. The shadcn wrapper uses this to
	 * map host theme tokens (e.g. `--popover`) to the kinetic CSS variables
	 * (`--kinetic-toast-fill`, `--kinetic-toast-fg-muted`) so toasts inherit
	 * the app theme.
	 */
	style?: CSSProperties;
}

/* ------------------------------ Global State ------------------------------ */

const store = {
	toasts: [] as readonly KineticItem[],
	listeners: new Set<() => void>(),
	version: 0,
	position: "top-right" as KineticPosition,
	options: undefined as Partial<KineticOptions> | undefined,

	getSnapshot: () => store.toasts,

	subscribe: (listener: () => void) => {
		store.listeners.add(listener);
		return () => {
			store.listeners.delete(listener);
		};
	},

	emit() {
		const emitVersion = ++this.version;
		for (const listener of [...this.listeners]) {
			if (this.version !== emitVersion) break;
			if (this.listeners.has(listener)) listener();
		}
	},

	update(fn: (prev: readonly KineticItem[]) => readonly KineticItem[]) {
		const prev = this.toasts;
		const next = fn(prev);
		if (Object.is(prev, next)) return;
		this.toasts = next;
		this.emit();
	},
};

const mountedDefaults: {
	position: KineticPosition;
	options: Partial<KineticOptions> | undefined;
}[] = [];

const syncMountedDefaults = () => {
	const defaults = mountedDefaults[mountedDefaults.length - 1];
	store.position = defaults?.position ?? "top-right";
	store.options = defaults?.options;
};

let idCounter = 0;
const generateId = () =>
	`${++idCounter}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const timeoutKey = (t: KineticItem) => `${t.id}:${t.instanceId}`;

/* ------------------------------- Toast API -------------------------------- */

const dismissPosition = (pos: KineticPosition) => {
	const live = store.getSnapshot().filter(
		(t) => (t.position ?? store.position) === pos && !t.exiting,
	);
	for (const item of live) {
		dismissToast(item.id, item.instanceId);
	}
};

const dismissToast = (id: string, instanceId?: string) => {
	const item = store.getSnapshot().find((t) =>
		instanceId ? t.id === id && t.instanceId === instanceId : t.id === id,
	);
	if (!item || item.exiting) return;
	const currentInstanceId = item.instanceId;

	store.update((prev) =>
		prev.map((t) =>
			t.id === id && t.instanceId === currentInstanceId
				? { ...t, exiting: true }
				: t,
		),
	);

	setTimeout(
		() =>
			store.update((prev) =>
				prev.filter(
					(t) => !(t.id === id && t.instanceId === currentInstanceId),
				),
			),
		EXIT_DURATION,
	);
};

const resolveAutopilot = (
	opts: InternalKineticOptions,
	duration: number | null,
): { expandDelayMs?: number; collapseDelayMs?: number } => {
	if (opts.autopilot === false || !duration || duration <= 0) return {};
	const cfg = typeof opts.autopilot === "object" ? opts.autopilot : undefined;
	const clamp = (v: number) => Math.min(duration, Math.max(0, v));
	const expandDelayMs = clamp(cfg?.expand ?? AUTO_EXPAND_DELAY);
	const rawCollapse = clamp(cfg?.collapse ?? AUTO_COLLAPSE_DELAY);
	const collapseDelayMs =
		cfg?.collapse === undefined && rawCollapse <= expandDelayMs
			? duration
			: rawCollapse;
	return collapseDelayMs > expandDelayMs
		? { expandDelayMs, collapseDelayMs }
		: {};
};

const mergeOptions = (options: InternalKineticOptions) => ({
	...store.options,
	...options,
	styles: { ...store.options?.styles, ...options.styles },
});

const buildKineticItem = (
	merged: InternalKineticOptions,
	id: string,
	fallbackPosition?: KineticPosition,
	promiseToken?: string,
): KineticItem => {
	const duration = merged.duration ?? DEFAULT_TOAST_DURATION;
	const auto = resolveAutopilot(merged, duration);
	return {
		...merged,
		id,
		instanceId: generateId(),
		promiseToken,
		position: merged.position ?? fallbackPosition ?? store.position,
		autoExpandDelayMs: auto.expandDelayMs,
		autoCollapseDelayMs: auto.collapseDelayMs,
		createdAt: Date.now(),
	};
};

const resolveMaxAge = (
	item: KineticItem,
	defaultMaxAge: number | null,
): number | null => {
	if (item.maxAge === null) return null;
	if (typeof item.maxAge === "number") return item.maxAge;
	return defaultMaxAge;
};

const createToast = (
	options: InternalKineticOptions,
	promiseToken?: string,
) => {
	const live = store.getSnapshot().filter((t) => !t.exiting);
	const merged = mergeOptions(options);

	const id = merged.id ?? generateId();
	const prev = live.find((t) => t.id === id);
	const resolvedState = merged.state ?? merged.type;
	const nextPromiseToken =
		promiseToken ??
		(prev?.promiseToken && resolvedState === "loading"
			? prev.promiseToken
			: undefined);
	const item = buildKineticItem(merged, id, prev?.position, nextPromiseToken);

	if (prev) {
		store.update((p) => p.map((t) => (t.id === id ? item : t)));
	} else {
		store.update((p) => [...p.filter((t) => t.id !== id), item]);
	}
	return {
		id,
		instanceId: item.instanceId,
		duration: merged.duration ?? DEFAULT_TOAST_DURATION,
	};
};

const updateToast = (
	id: string,
	options: InternalKineticOptions,
	expectedPromiseToken?: string,
) => {
	const existing = store.getSnapshot().find(
		(toast) =>
			toast.id === id &&
			(expectedPromiseToken === undefined ||
				toast.promiseToken === expectedPromiseToken),
	);
	if (!existing || existing.exiting) return;

	const item = buildKineticItem(mergeOptions(options), id, existing.position);
	store.update((prev) =>
		prev.map((toast) =>
			toast.id === id && toast.instanceId === existing.instanceId ? item : toast,
		),
	);
};

export interface KineticPromiseOptions<T = unknown> {
	loading: KineticOptions;
	success: KineticOptions | ((data: T) => KineticOptions);
	error: KineticOptions | ((err: unknown) => KineticOptions);
	action?: KineticOptions | ((data: T) => KineticOptions);
	position?: KineticPosition;
}

export const kinetic = {
	show: (opts: KineticOptions) => createToast({ ...opts, state: opts.type }).id,
	success: (opts: KineticOptions) =>
		createToast({ ...opts, state: "success" }).id,
	error: (opts: KineticOptions) => createToast({ ...opts, state: "error" }).id,
	warning: (opts: KineticOptions) =>
		createToast({ ...opts, state: "warning" }).id,
	info: (opts: KineticOptions) => createToast({ ...opts, state: "info" }).id,
	action: (opts: KineticOptions) => createToast({ ...opts, state: "action" }).id,

	promise: <T,>(
		promise: Promise<T> | (() => Promise<T>),
		opts: KineticPromiseOptions<T>,
	): Promise<T> => {
		const promiseToken = generateId();
		const { id } = createToast(
			{
				...opts.loading,
				state: "loading",
				duration: null,
				// Long-running promises must not be killed by the navigation
				// history cap. Callers can still opt back in by passing
				// `maxAge: <ms>` in `opts.loading`.
				maxAge: opts.loading.maxAge ?? null,
				position: opts.position ?? opts.loading.position,
			},
			promiseToken,
		);

		const showError = (err: unknown) => {
			const errorOpts =
				typeof opts.error === "function" ? opts.error(err) : opts.error;
			updateToast(id, { ...errorOpts, state: "error", id }, promiseToken);
		};

		let p: Promise<T>;
		try {
			p = typeof promise === "function" ? promise() : promise;
		} catch (err) {
			showError(err);
			throw err;
		}

		p.then((data) => {
			if (opts.action) {
				const actionOpts =
					typeof opts.action === "function" ? opts.action(data) : opts.action;
				updateToast(id, { ...actionOpts, state: "action", id }, promiseToken);
			} else {
				const successOpts =
					typeof opts.success === "function"
						? opts.success(data)
						: opts.success;
				updateToast(id, { ...successOpts, state: "success", id }, promiseToken);
			}
		}).catch(showError);

		return p;
	},

	dismiss: dismissToast,

	clear: (position?: KineticPosition) =>
		store.update((prev) =>
			position ? prev.filter((t) => t.position !== position) : [],
		),
};

/* ------------------------------ Toaster Component ------------------------- */

function useResolvedTheme(
	theme: "light" | "dark" | "system" | undefined,
): "light" | "dark" {
	const [resolved, setResolved] = useState<"light" | "dark">(() => {
		if (theme === "light" || theme === "dark") return theme;
		if (typeof window === "undefined") return "light";
		return window.matchMedia("(prefers-color-scheme: dark)").matches
			? "dark"
			: "light";
	});

	useEffect(() => {
		if (theme === "light" || theme === "dark") {
			setResolved(theme);
			return;
		}
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		const handler = (e: MediaQueryListEvent) =>
			setResolved(e.matches ? "dark" : "light");
		setResolved(mq.matches ? "dark" : "light");
		mq.addEventListener("change", handler);
		return () => mq.removeEventListener("change", handler);
	}, [theme]);

	return resolved;
}

export function Toaster({
	children,
	position = "top-right",
	offset,
	options,
	theme,
	closeButton = false,
	navigation = false,
	maxAge = DEFAULT_MAX_AGE,
	style,
}: KineticToasterProps) {
	const resolvedTheme = useResolvedTheme(theme);
	const toasts = useSyncExternalStore(
		store.subscribe,
		store.getSnapshot,
		store.getSnapshot,
	);
	const [activeId, setActiveId] = useState<string>();
	const [mounted, setMounted] = useState(false);
	const [selectedIds, setSelectedIds] = useState<
		Partial<Record<KineticPosition, string>>
	>({});

	const hoveredKeysRef = useRef(new Set<string>());
	const timersRef = useRef(new Map<string, number>());
	// Wall-clock max-age timers. Separate from `timersRef` because they MUST
	// NOT pause on hover — even sticky toasts should age out of the nav queue.
	const maxAgeTimersRef = useRef(new Map<string, number>());
	const listRef = useRef(toasts);
	const latestRef = useRef<string | undefined>(undefined);
	const liveHoverIdsRef = useRef(new Map<string, string>());
	const defaultsRef = useRef({ position, options });
	const handlersCache = useRef(
		new Map<
			string,
			{
				hoverKey: string;
				instanceId: string;
				enter: MouseEventHandler<HTMLDivElement>;
				leave: MouseEventHandler<HTMLDivElement>;
				dismiss: () => void;
			}
		>(),
	);

	useEffect(() => {
		const defaults = defaultsRef.current;
		mountedDefaults.push(defaults);
		syncMountedDefaults();

		return () => {
			const index = mountedDefaults.indexOf(defaults);
			if (index !== -1) mountedDefaults.splice(index, 1);
			syncMountedDefaults();
		};
	}, []);

	useEffect(() => {
		const defaults = defaultsRef.current;
		defaults.position = position;
		defaults.options = options;
		syncMountedDefaults();
	}, [position, options]);

	useEffect(() => {
		setMounted(true);
	}, []);

	const clearAllTimers = useCallback(() => {
		for (const t of timersRef.current.values()) clearTimeout(t);
		timersRef.current.clear();
	}, []);

	const clearAllMaxAgeTimers = useCallback(() => {
		for (const t of maxAgeTimersRef.current.values()) clearTimeout(t);
		maxAgeTimersRef.current.clear();
	}, []);

	const schedule = useCallback((items: readonly KineticItem[]) => {
		if (hoveredKeysRef.current.size > 0) return;

		for (const item of items) {
			if (item.exiting) continue;
			const key = timeoutKey(item);
			if (timersRef.current.has(key)) continue;

			if (item.duration === null) continue;
			const dur = item.duration ?? DEFAULT_TOAST_DURATION;
			if (dur <= 0) continue;

			timersRef.current.set(
				key,
				window.setTimeout(() => dismissToast(item.id, item.instanceId), dur),
			);
		}
	}, []);

	const scheduleMaxAge = useCallback(
		(items: readonly KineticItem[]) => {
			for (const item of items) {
				if (item.exiting) continue;
				const key = timeoutKey(item);
				if (maxAgeTimersRef.current.has(key)) continue;

				const max = resolveMaxAge(item, maxAge);
				if (max === null || max <= 0) continue;

				const elapsed = Date.now() - item.createdAt;
				const remaining = Math.max(0, max - elapsed);

				maxAgeTimersRef.current.set(
					key,
					window.setTimeout(
						() => dismissToast(item.id, item.instanceId),
						remaining,
					),
				);
			}
		},
		[maxAge],
	);

	useEffect(
		() => () => {
			clearAllTimers();
			clearAllMaxAgeTimers();
		},
		[clearAllTimers, clearAllMaxAgeTimers],
	);

	const activePositions = useMemo(() => {
		const map = new Map<KineticPosition, KineticItem[]>();
		for (const toast of toasts) {
			const pos = toast.position ?? position;
			const items = map.get(pos);
			if (items) {
				items.push(toast);
			} else {
				map.set(pos, [toast]);
			}
		}
		return map;
	}, [toasts, position]);

	useEffect(() => {
		listRef.current = toasts;

		const currentLive = toasts.filter((toast) => !toast.exiting);
		latestRef.current = currentLive[currentLive.length - 1]?.id;
		const livePositions = new Set(
			currentLive.map((toast) => toast.position ?? position),
		);

		const toastKeys = new Set(currentLive.map(timeoutKey));
		for (const [key, timer] of timersRef.current) {
			if (!toastKeys.has(key)) {
				clearTimeout(timer);
				timersRef.current.delete(key);
			}
		}
		const toastIds = new Set(toasts.map((toast) => toast.id));
		for (const id of handlersCache.current.keys()) {
			if (!toastIds.has(id)) handlersCache.current.delete(id);
		}

		setSelectedIds((prev) => {
			const next = { ...prev };
			let changed = false;
			for (const pos of Object.keys(prev) as KineticPosition[]) {
				if (
					!livePositions.has(pos) ||
					!currentLive.some(
						(toast) => toast.id === prev[pos] && (toast.position ?? position) === pos,
					)
				) {
					delete next[pos];
					changed = true;
				}
			}
			return changed ? next : prev;
		});

		// Recompute from the original creation time so maxAge changes take
		// effect without extending the deadline of an existing toast.
		clearAllMaxAgeTimers();
		scheduleMaxAge(toasts);
	}, [toasts, scheduleMaxAge, clearAllMaxAgeTimers, position]);

	const activeHover = useCallback(() => {
		let active = latestRef.current;
		for (const key of hoveredKeysRef.current) {
			active = liveHoverIdsRef.current.get(key) ?? active;
		}
		return active;
	}, []);

	useEffect(() => {
		const liveHoverIds = new Map<string, string>();
		const mountedHoverKeys = new Set<string>();
		for (const [pos, items] of activePositions) {
			const live = items.filter((toast) => !toast.exiting);
			if (navigation) {
				const vKey = viewportKey(pos);
				mountedHoverKeys.add(vKey);
				const selected = selectedToast(live, selectedIds[pos]);
				if (selected) liveHoverIds.set(vKey, selected.id);
			} else {
				for (const toast of items) {
					mountedHoverKeys.add(toastHoverKey(pos, toast.id));
				}
				for (const toast of live) {
					liveHoverIds.set(toastHoverKey(pos, toast.id), toast.id);
				}
			}
		}
		liveHoverIdsRef.current = liveHoverIds;

		for (const key of hoveredKeysRef.current) {
			if (!mountedHoverKeys.has(key)) hoveredKeysRef.current.delete(key);
		}
		setActiveId(activeHover());
		schedule(toasts);
	}, [activeHover, activePositions, navigation, schedule, selectedIds, toasts]);

	const getHandlers = useCallback(
		(item: KineticItem, key = item.id) => {
			const cached = handlersCache.current.get(item.id);
			if (cached?.hoverKey === key && cached.instanceId === item.instanceId) {
				return cached;
			}

			const handlers = {
				hoverKey: key,
				instanceId: item.instanceId,
				enter: () => {
					const keys = hoveredKeysRef.current;
					if (keys.size === 0) clearAllTimers();
					keys.delete(key);
					keys.add(key);
					setActiveId(item.id);
				},
				leave: () => {
					hoveredKeysRef.current.delete(key);
					setActiveId(activeHover());
					schedule(listRef.current);
				},
				dismiss: () => dismissToast(item.id, item.instanceId),
			};

			handlersCache.current.set(item.id, handlers);
			return handlers;
		},
		[activeHover, clearAllTimers, schedule],
	);

	const getViewportStyle = useCallback(
		(pos: KineticPosition): CSSProperties | undefined => {
			const s: CSSProperties = style ? { ...style } : {};

			if (offset !== undefined) {
				const o =
					typeof offset === "object"
						? offset
						: { top: offset, right: offset, bottom: offset, left: offset };

				const px = (v: KineticOffsetValue) =>
					typeof v === "number" ? `${v}px` : v;

				if (pos.startsWith("top") && o.top !== undefined) s.top = px(o.top);
				if (pos.startsWith("bottom") && o.bottom !== undefined)
					s.bottom = px(o.bottom);
				if (pos.endsWith("left") && o.left !== undefined) s.left = px(o.left);
				if (pos.endsWith("right") && o.right !== undefined) s.right = px(o.right);
			}

			return Object.keys(s).length > 0 ? s : undefined;
		},
		[offset, style],
	);

	const navigate = (pos: KineticPosition, dir: -1 | 1) => {
		const live = (activePositions.get(pos) ?? []).filter((toast) => !toast.exiting);
		const current = selectedToast(live, selectedIds[pos]);
		const currentIndex = current ? live.indexOf(current) : -1;
		const nextIndex = Math.max(0, Math.min(live.length - 1, currentIndex + dir));
		const next = live[nextIndex];
		if (!next || next === current) return;

		setSelectedIds((prev) => ({ ...prev, [pos]: next.id }));
		if (hoveredKeysRef.current.has(viewportKey(pos))) setActiveId(next.id);
	};

	const viewports = Array.from(activePositions, ([pos, items]) => {
		const pill = pillAlign(pos);
		const expand = expandDir(pos);
		const live = items.filter((t) => !t.exiting);
		const selected = selectedToast(live.length > 0 ? live : items, selectedIds[pos]);
		const showNav = navigation && live.length > 1 && !selected?.exiting;
		const selIdx = live.findIndex((toast) => toast.id === selected?.id);

		// In navigation mode, render ONE Kinetic per viewport with a stable
		// React key so switching toasts via `<` `>` updates props on the same
		// instance and triggers Kinetic's existing morph animation, rather
		// than unmounting + remounting (which would re-render abruptly).
		if (navigation && selected) {
			const h = getHandlers(selected, viewportKey(pos));
			return (
				<section
					key={pos}
					data-kinetic-viewport
					data-position={pos}
					data-theme={theme ? resolvedTheme : undefined}
					aria-live="polite"
					style={getViewportStyle(pos)}
				>
					<Kinetic
						key={`viewport-${pos}`}
						id={selected.id}
						state={selected.state}
						title={selected.title}
						description={selected.description}
						position={pill}
						expand={expand}
						icon={selected.icon}
						fill={selected.fill}
						styles={selected.styles}
						button={selected.button}
						roundness={selected.roundness}
						exiting={selected.exiting}
						autoExpandDelayMs={selected.autoExpandDelayMs}
						autoCollapseDelayMs={selected.autoCollapseDelayMs}
						refreshKey={selected.instanceId}
						canExpand={activeId === undefined || activeId === selected.id}
						closeButton={closeButton}
						navIndex={showNav ? selIdx : undefined}
						navTotal={showNav ? live.length : undefined}
						onNavigate={(dir) => navigate(pos, dir)}
						onMouseEnter={h.enter}
						onMouseLeave={h.leave}
						onDismiss={h.dismiss}
						onClear={() => dismissPosition(pos)}
					/>
				</section>
			);
		}

		return (
			<section
				key={pos}
				data-kinetic-viewport
				data-position={pos}
				data-theme={theme ? resolvedTheme : undefined}
				aria-live="polite"
				style={getViewportStyle(pos)}
			>
				{items.map((item) => {
					const h = getHandlers(item, toastHoverKey(pos, item.id));
					return (
						<Kinetic
							key={item.id}
							id={item.id}
							state={item.state}
							title={item.title}
							description={item.description}
							position={pill}
							expand={expand}
							icon={item.icon}
							fill={item.fill}
							styles={item.styles}
							button={item.button}
							roundness={item.roundness}
							exiting={item.exiting}
							autoExpandDelayMs={item.autoExpandDelayMs}
							autoCollapseDelayMs={item.autoCollapseDelayMs}
							refreshKey={item.instanceId}
							canExpand={activeId === undefined || activeId === item.id}
							closeButton={closeButton}
							onMouseEnter={h.enter}
							onMouseLeave={h.leave}
							onDismiss={h.dismiss}
						/>
					);
				})}
			</section>
		);
	});

	return (
		<>
			{children}
			{!mounted || typeof document === "undefined"
				? null
				: createPortal(<>{viewports}</>, document.body)}
		</>
	);
}
