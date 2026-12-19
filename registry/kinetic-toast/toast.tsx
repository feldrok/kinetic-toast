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

const pillAlign = (pos: KineticPosition): "left" | "center" | "right" =>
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

let idPrefix: string | undefined;
let idCounter = 0;
const generateId = () => {
	idPrefix ??= `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-`;
	return `${idPrefix}${++idCounter}`;
};

let instanceCounter = 0;
const nextInstanceId = () => `${++instanceCounter}`;

/* ------------------------------- Toast API -------------------------------- */

const dismissPosition = (pos: KineticPosition) => {
	const targets = new Map<string, string>();
	store.update((prev) => {
		let changed = false;
		const next = prev.map((t) => {
			if ((t.position ?? store.position) === pos && !t.exiting) {
				targets.set(t.id, t.instanceId);
				changed = true;
				return { ...t, exiting: true };
			}
			return t;
		});
		return changed ? next : prev;
	});

	if (targets.size === 0) return;

	setTimeout(() => {
		store.update((prev) => {
			let removed = false;
			const next = prev.filter((t) => {
				if (targets.get(t.id) === t.instanceId) {
					removed = true;
					return false;
				}
				return true;
			});
			return removed ? next : prev;
		});
	}, EXIT_DURATION);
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

	setTimeout(() => {
		store.update((prev) => {
			let removed = false;
			const next = prev.filter((t) => {
				if (t.id === id && t.instanceId === currentInstanceId) {
					removed = true;
					return false;
				}
				return true;
			});
			return removed ? next : prev;
		});
	}, EXIT_DURATION);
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

const mergeStyles = (
	base?: KineticOptions["styles"],
	override?: KineticOptions["styles"],
) => {
	if (!base) return override;
	if (!override) return base;
	return { ...base, ...override };
};

const buildKineticItem = (
	options: InternalKineticOptions,
	state: KineticState | undefined,
	id: string,
	fallbackPosition?: KineticPosition,
	promiseToken?: string,
): KineticItem => {
	const resolvedDuration =
		options.duration !== undefined
			? options.duration
			: store.options?.duration;
	const duration = resolvedDuration ?? DEFAULT_TOAST_DURATION;
	const autopilot =
		options.autopilot !== undefined
			? options.autopilot
			: store.options?.autopilot;
	const auto = resolveAutopilot({ autopilot }, duration);
	const styles = mergeStyles(store.options?.styles, options.styles);
	return {
		...store.options,
		...options,
		duration: resolvedDuration,
		autopilot,
		state,
		styles,
		id,
		instanceId: nextInstanceId(),
		promiseToken,
		position:
			options.position ??
			store.options?.position ??
			fallbackPosition ??
			store.position,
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
	state?: KineticState,
	promiseToken?: string,
) => {
	const resolvedId = options.id ?? store.options?.id;
	const hasExplicitId = resolvedId !== undefined;
	const id = resolvedId ?? generateId();

	let prev: KineticItem | undefined;
	if (hasExplicitId) {
		const snap = store.getSnapshot();
		for (let i = 0; i < snap.length; i++) {
			const t = snap[i];
			if (!t.exiting && t.id === id) {
				prev = t;
				break;
			}
		}
	}
	const resolvedState = state ?? options.state ?? options.type ?? store.options?.type;
	const nextPromiseToken =
		promiseToken ??
		(prev?.promiseToken && resolvedState === "loading"
			? prev.promiseToken
			: undefined);
	const item = buildKineticItem(
		options,
		state ?? options.state,
		id,
		prev?.position,
		nextPromiseToken,
	);

	if (!hasExplicitId) {
		store.update((p) => [...p, item]);
	} else if (prev) {
		store.update((p) => p.map((t) => (t.id === id ? item : t)));
	} else {
		store.update((p) => {
			let hasSameId = false;
			for (let i = 0; i < p.length; i++) {
				if (p[i].id === id) {
					hasSameId = true;
					break;
				}
			}
			return hasSameId
				? [...p.filter((t) => t.id !== id), item]
				: [...p, item];
		});
	}
	return {
		id,
		instanceId: item.instanceId,
		duration:
			options.duration !== undefined
				? options.duration
				: (store.options?.duration ?? DEFAULT_TOAST_DURATION),
	};
};

const updateToast = (
	id: string,
	options: InternalKineticOptions,
	state: KineticState,
	expectedPromiseToken?: string,
) => {
	const existing = store.getSnapshot().find(
		(toast) =>
			toast.id === id &&
			(expectedPromiseToken === undefined ||
				toast.promiseToken === expectedPromiseToken),
	);
	if (!existing || existing.exiting) return;

	const item = buildKineticItem(options, state, id, existing.position);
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
	show: (opts: KineticOptions) => createToast(opts, opts.type).id,
	success: (opts: KineticOptions) => createToast(opts, "success").id,
	error: (opts: KineticOptions) => createToast(opts, "error").id,
	warning: (opts: KineticOptions) => createToast(opts, "warning").id,
	info: (opts: KineticOptions) => createToast(opts, "info").id,
	action: (opts: KineticOptions) => createToast(opts, "action").id,

	promise: <T,>(
		promise: Promise<T> | (() => Promise<T>),
		opts: KineticPromiseOptions<T>,
	): Promise<T> => {
		const promiseToken = generateId();
		const { id } = createToast(
			{
				...opts.loading,
				duration: null,
				// Long-running promises must not be killed by the navigation
				// history cap. Callers can still opt back in by passing
				// `maxAge: <ms>` in `opts.loading`.
				maxAge: opts.loading.maxAge ?? null,
				position: opts.position ?? opts.loading.position,
			},
			"loading",
			promiseToken,
		);

		const showError = (err: unknown) => {
			const errorOpts =
				typeof opts.error === "function" ? opts.error(err) : opts.error;
			updateToast(id, errorOpts, "error", promiseToken);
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
				updateToast(id, actionOpts, "action", promiseToken);
			} else {
				const successOpts =
					typeof opts.success === "function"
						? opts.success(data)
						: opts.success;
				updateToast(id, successOpts, "success", promiseToken);
			}
		}).catch(showError);

		return p;
	},

	dismiss: dismissToast,

	clear: (position?: KineticPosition) =>
		store.update((prev) => {
			if (prev.length === 0) return prev;
			if (!position) return [];
			let removed = false;
			const next = prev.filter((t) => {
				if (t.position === position) {
					removed = true;
					return false;
				}
				return true;
			});
			return removed ? next : prev;
		}),
};

/* ------------------------------ Toaster Component ------------------------- */

const prefersReducedMotionQuery = "(prefers-reduced-motion: reduce)";

const getReducedMotionSnapshot = (): boolean => {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return false;
	}
	return window.matchMedia(prefersReducedMotionQuery).matches;
};

const subscribeReducedMotion = (listener: () => void) => {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return () => {};
	}
	const mq = window.matchMedia(prefersReducedMotionQuery);
	mq.addEventListener("change", listener);
	return () => mq.removeEventListener("change", listener);
};

function useResolvedTheme(
	theme: "light" | "dark" | "system" | undefined,
): "light" | "dark" {
	const [resolved, setResolved] = useState<"light" | "dark">(() => {
		if (theme === "light" || theme === "dark") return theme;
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
			return "light";
		}
		return window.matchMedia("(prefers-color-scheme: dark)").matches
			? "dark"
			: "light";
	});

	useEffect(() => {
		if (theme === "light" || theme === "dark") {
			setResolved(theme);
			return;
		}
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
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
	const prefersReducedMotion = useSyncExternalStore(
		subscribeReducedMotion,
		getReducedMotionSnapshot,
		() => false,
	);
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
	const prevMaxAgeRef = useRef(maxAge);
	const selectedIdsRef = useRef(selectedIds);
	selectedIdsRef.current = selectedIds;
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
	const viewportHandlersCache = useRef(
		new Map<
			KineticPosition,
			{
				navigate: (dir: -1 | 1) => void;
				clear: () => void;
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

		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			if (item.exiting) continue;
			const key = item.instanceId;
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
			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				if (item.exiting) continue;
				const key = item.instanceId;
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
		for (let i = 0; i < toasts.length; i++) {
			const toast = toasts[i];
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
	const activePositionsRef = useRef(activePositions);
	activePositionsRef.current = activePositions;

	useEffect(() => {
		listRef.current = toasts;

		const currentLive: KineticItem[] = [];
		const livePositions = new Set<KineticPosition>();
		const liveInstanceIds = new Set<string>();
		const toastIds = new Set<string>();

		for (let i = 0; i < toasts.length; i++) {
			const toast = toasts[i];
			toastIds.add(toast.id);
			if (!toast.exiting) {
				currentLive.push(toast);
				livePositions.add(toast.position ?? position);
				liveInstanceIds.add(toast.instanceId);
			}
		}

		latestRef.current = currentLive[currentLive.length - 1]?.id;

		for (const [key, timer] of timersRef.current) {
			if (!liveInstanceIds.has(key)) {
				clearTimeout(timer);
				timersRef.current.delete(key);
			}
		}
		for (const id of handlersCache.current.keys()) {
			if (!toastIds.has(id)) handlersCache.current.delete(id);
		}

		setSelectedIds((prev) => {
			const keys = Object.keys(prev) as KineticPosition[];
			if (keys.length === 0) return prev;
			let next: Partial<Record<KineticPosition, string>> | undefined;
			for (let i = 0; i < keys.length; i++) {
				const pos = keys[i];
				if (
					!livePositions.has(pos) ||
					!currentLive.some(
						(toast) => toast.id === prev[pos] && (toast.position ?? position) === pos,
					)
				) {
					if (!next) next = { ...prev };
					delete next[pos];
				}
			}
			return next ?? prev;
		});

		// Only rebuild all max-age timers when the Toaster `maxAge` prop
		// changes; normal toast updates prune removed/exiting keys and
		// schedule only newly added or replaced instances.
		if (prevMaxAgeRef.current !== maxAge) {
			prevMaxAgeRef.current = maxAge;
			clearAllMaxAgeTimers();
		} else {
			for (const [key, timer] of maxAgeTimersRef.current) {
				if (!liveInstanceIds.has(key)) {
					clearTimeout(timer);
					maxAgeTimersRef.current.delete(key);
				}
			}
		}
		scheduleMaxAge(toasts);
	}, [toasts, maxAge, scheduleMaxAge, clearAllMaxAgeTimers, position]);

	const viewportModels = useMemo(
		() =>
			Array.from(activePositions, ([pos, items]) => {
				const live: KineticItem[] = [];
				for (let i = 0; i < items.length; i++) {
					if (!items[i].exiting) live.push(items[i]);
				}
				const selected = selectedToast(
					live.length > 0 ? live : items,
					selectedIds[pos],
				);
				const showNav = navigation && live.length > 1 && !selected?.exiting;
				const selIdx = selected
					? live.findIndex((toast) => toast.id === selected.id)
					: -1;
				return {
					pos,
					items,
					live,
					pill: pillAlign(pos),
					expand: expandDir(pos),
					selected,
					showNav,
					selIdx,
				};
			}),
		[activePositions, navigation, selectedIds],
	);

	const activeHover = useCallback(() => {
		let active = latestRef.current;
		for (const key of hoveredKeysRef.current) {
			active = liveHoverIdsRef.current.get(key) ?? active;
		}
		return active;
	}, []);

	useEffect(() => {
		const liveHoverIds = new Map<string, string>();
		const hasHoverLocks = hoveredKeysRef.current.size > 0;
		const mountedHoverKeys = hasHoverLocks ? new Set<string>() : null;
		for (let i = 0; i < viewportModels.length; i++) {
			const { pos, items, live, selected } = viewportModels[i];
			if (navigation) {
				const vKey = viewportKey(pos);
				if (mountedHoverKeys) mountedHoverKeys.add(vKey);
				if (selected && !selected.exiting) liveHoverIds.set(vKey, selected.id);
			} else {
				if (mountedHoverKeys) {
					for (let j = 0; j < items.length; j++) {
						mountedHoverKeys.add(toastHoverKey(pos, items[j].id));
					}
				}
				for (let j = 0; j < live.length; j++) {
					liveHoverIds.set(toastHoverKey(pos, live[j].id), live[j].id);
				}
			}
		}
		liveHoverIdsRef.current = liveHoverIds;

		if (mountedHoverKeys) {
			for (const key of hoveredKeysRef.current) {
				if (!mountedHoverKeys.has(key)) hoveredKeysRef.current.delete(key);
			}
		}
		setActiveId(activeHover());
		schedule(toasts);
	}, [activeHover, navigation, schedule, toasts, viewportModels]);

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

	const viewportStyleCache = useMemo(
		() => new Map<KineticPosition, CSSProperties | undefined>(),
		// biome-ignore lint/correctness/useExhaustiveDependencies: reset cache when offset or style changes
		[offset, style],
	);

	const getViewportStyle = useCallback(
		(pos: KineticPosition): CSSProperties | undefined => {
			if (viewportStyleCache.has(pos)) return viewportStyleCache.get(pos);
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

			const computed = Object.keys(s).length > 0 ? s : undefined;
			viewportStyleCache.set(pos, computed);
			return computed;
		},
		[viewportStyleCache, offset, style],
	);

	const navigate = useCallback((pos: KineticPosition, dir: -1 | 1) => {
		const live = (activePositionsRef.current.get(pos) ?? []).filter(
			(toast) => !toast.exiting,
		);
		const current = selectedToast(live, selectedIdsRef.current[pos]);
		const currentIndex = current ? live.indexOf(current) : -1;
		const nextIndex = Math.max(0, Math.min(live.length - 1, currentIndex + dir));
		const next = live[nextIndex];
		if (!next || next === current) return;

		setSelectedIds((prev) =>
			prev[pos] === next.id ? prev : { ...prev, [pos]: next.id },
		);
		if (hoveredKeysRef.current.has(viewportKey(pos))) setActiveId(next.id);
	}, []);

	const getViewportHandlers = useCallback(
		(pos: KineticPosition) => {
			let cached = viewportHandlersCache.current.get(pos);
			if (cached) return cached;
			cached = {
				navigate: (dir: -1 | 1) => navigate(pos, dir),
				clear: () => dismissPosition(pos),
			};
			viewportHandlersCache.current.set(pos, cached);
			return cached;
		},
		[navigate],
	);

	const viewports = viewportModels.map(
		({ pos, items, live, pill, expand, selected, showNav, selIdx }) => {
			// In navigation mode, render ONE Kinetic per viewport with a stable
			// React key so switching toasts via `<` `>` updates props on the same
			// instance and triggers Kinetic's existing morph animation, rather
			// than unmounting + remounting (which would re-render abruptly).
			if (navigation && selected) {
				const h = getHandlers(selected, viewportKey(pos));
				const vh = getViewportHandlers(pos);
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
							reducedMotion={prefersReducedMotion}
							autoExpandDelayMs={selected.autoExpandDelayMs}
							autoCollapseDelayMs={selected.autoCollapseDelayMs}
							refreshKey={selected.instanceId}
							canExpand={activeId === undefined || activeId === selected.id}
							closeButton={closeButton}
							navIndex={showNav ? selIdx : undefined}
							navTotal={showNav ? live.length : undefined}
							onNavigate={vh.navigate}
							onMouseEnter={h.enter}
							onMouseLeave={h.leave}
							onDismiss={h.dismiss}
							onClear={vh.clear}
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
								reducedMotion={prefersReducedMotion}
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
		},
	);

	return (
		<>
			{children}
			{!mounted || typeof document === "undefined"
				? null
				: createPortal(<>{viewports}</>, document.body)}
		</>
	);
}
