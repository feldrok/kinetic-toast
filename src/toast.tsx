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
import { createKineticStore } from "./core-store";
import { Kinetic } from "./kinetic";
import { getSystemThemeSnapshot, subscribeSystemTheme } from "./system-theme";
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

interface KineticViewportModel {
	position: KineticPosition;
	pill: "left" | "center" | "right";
	expand: "top" | "bottom";
	items: KineticItem[];
	live: KineticItem[];
	selectedId?: string;
	showNav: boolean;
	selectedIndex: number;
}

const groupToastsByPosition = (
	toasts: readonly KineticItem[],
	fallbackPosition: KineticPosition,
) => {
	const map = new Map<KineticPosition, KineticItem[]>();
	for (const toast of toasts) {
		const pos = toast.position ?? fallbackPosition;
		const items = map.get(pos);
		if (items) {
			items.push(toast);
		} else {
			map.set(pos, [toast]);
		}
	}
	return map;
};

const getSelectedToastId = (
	items: readonly KineticItem[],
	live: readonly KineticItem[],
	selectedId?: string,
) => {
	if (live.length > 0) {
		if (selectedId && live.some((toast) => toast.id === selectedId)) {
			return selectedId;
		}
		// Default to the newest live toast so brand-new arrivals are visible
		// immediately. Older toasts remain reachable through `<` `>`.
		return live[live.length - 1]?.id;
	}
	if (selectedId && items.some((toast) => toast.id === selectedId)) {
		return selectedId;
	}
	return items[items.length - 1]?.id;
};

const pruneSelectedIds = (
	prev: Partial<Record<KineticPosition, string>>,
	liveToasts: readonly KineticItem[],
	fallbackPosition: KineticPosition,
): Partial<Record<KineticPosition, string>> => {
	let changed = false;
	const next: Partial<Record<KineticPosition, string>> = { ...prev };
	for (const pos of Object.keys(next) as KineticPosition[]) {
		const id = next[pos];
		const stillLiveAtPos =
			id !== undefined &&
			liveToasts.some(
				(toast) =>
					toast.id === id && (toast.position ?? fallbackPosition) === pos,
			);
		if (!stillLiveAtPos) {
			delete next[pos];
			changed = true;
		}
	}
	return changed ? next : prev;
};

const deriveViewportModels = ({
	toasts,
	fallbackPosition,
	selectedIds,
	navigation,
}: {
	toasts: readonly KineticItem[];
	fallbackPosition: KineticPosition;
	selectedIds: Partial<Record<KineticPosition, string>>;
	navigation: boolean;
}): KineticViewportModel[] => {
	const grouped = groupToastsByPosition(toasts, fallbackPosition);
	const models: KineticViewportModel[] = [];

	for (const [pos, items] of grouped) {
		const live = items.filter((toast) => !toast.exiting);
		const selectedId = getSelectedToastId(items, live, selectedIds[pos]);
		const displayItem = items.find((toast) => toast.id === selectedId);
		const showNav = navigation && live.length > 1 && !displayItem?.exiting;

		models.push({
			position: pos,
			pill: pillAlign(pos),
			expand: expandDir(pos),
			items,
			live,
			selectedId,
			showNav,
			selectedIndex: live.findIndex((toast) => toast.id === selectedId),
		});
	}

	return models;
};

/* ------------------------------ Global State ------------------------------ */

interface ToasterDefaultsEntry {
	position: KineticPosition;
	options: Partial<KineticOptions> | undefined;
}

const INITIAL_DEFAULT_POSITION: KineticPosition = "top-right";

const store = createKineticStore<KineticItem>();
let defaultPosition: KineticPosition = INITIAL_DEFAULT_POSITION;
let defaultOptions: Partial<KineticOptions> | undefined;
const mountedDefaults: ToasterDefaultsEntry[] = [];

const syncToasterDefaults = () => {
	const active = mountedDefaults[mountedDefaults.length - 1];
	defaultPosition = active?.position ?? INITIAL_DEFAULT_POSITION;
	defaultOptions = active?.options;
};

const hoverToastKey = (pos: KineticPosition, id: string) => `${pos}:${id}`;

let idCounter = 0;
const generateId = () =>
	`${++idCounter}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const timeoutKey = (t: KineticItem) => `${t.id}:${t.instanceId}`;

/* ------------------------------- Toast API -------------------------------- */

const dismissPosition = (pos: KineticPosition) => {
	const live = store.getSnapshot().filter(
		(t) => (t.position ?? defaultPosition) === pos && !t.exiting,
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
	if (collapseDelayMs <= expandDelayMs) return {};
	return { expandDelayMs, collapseDelayMs };
};

const mergeOptions = (options: InternalKineticOptions) => ({
	...defaultOptions,
	...options,
	styles: { ...defaultOptions?.styles, ...options.styles },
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
		position: merged.position ?? fallbackPosition ?? defaultPosition,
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
	const existing = store.getSnapshot().find((t) =>
		expectedPromiseToken !== undefined
			? t.id === id && t.promiseToken === expectedPromiseToken
			: t.id === id,
	);
	if (!existing || existing.exiting) return;

	const item = buildKineticItem(mergeOptions(options), id, existing.position);
	store.update((prev) =>
		prev.map((t) =>
			t.id === id && t.instanceId === existing.instanceId ? item : t,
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

		let p: Promise<T>;
		try {
			p = typeof promise === "function" ? promise() : promise;
		} catch (err) {
			const errorOpts =
				typeof opts.error === "function" ? opts.error(err) : opts.error;
			updateToast(id, { ...errorOpts, state: "error", id }, promiseToken);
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
		}).catch((err) => {
			const errorOpts =
				typeof opts.error === "function" ? opts.error(err) : opts.error;
			updateToast(id, { ...errorOpts, state: "error", id }, promiseToken);
		});

		return p;
	},

	dismiss: dismissToast,

	clear: (position?: KineticPosition) =>
		store.update((prev) =>
			position ? prev.filter((t) => t.position !== position) : [],
		),
};

const viewportStyle = (
	pos: KineticPosition,
	offset?: KineticOffsetValue | KineticOffsetConfig,
	style?: CSSProperties,
): CSSProperties | undefined => {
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
};

/* ------------------------------ Toaster Component ------------------------- */

function useResolvedTheme(
	theme: "light" | "dark" | "system" | undefined,
): "light" | "dark" {
	const systemTheme = useSyncExternalStore(
		subscribeSystemTheme,
		getSystemThemeSnapshot,
		() => "light" as const,
	);

	return theme === "light" || theme === "dark" ? theme : systemTheme;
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
	const listRef = useRef<readonly KineticItem[]>(toasts);
	const latestRef = useRef<string | undefined>(undefined);
	const selectedIdsRef = useRef(selectedIds);
	selectedIdsRef.current = selectedIds;
	const selectedByPosRef = useRef(new Map<KineticPosition, string>());
	const defaultsEntryRef = useRef<ToasterDefaultsEntry>({ position, options });
	const handlersCache = useRef(
		new Map<
			string,
			{
				hoverKey: string;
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
				enter: MouseEventHandler<HTMLDivElement>;
				leave: MouseEventHandler<HTMLDivElement>;
				clear: () => void;
				navigate: (dir: -1 | 1) => void;
			}
		>(),
	);

	useEffect(() => {
		const entry = defaultsEntryRef.current;
		mountedDefaults.push(entry);
		syncToasterDefaults();

		return () => {
			const index = mountedDefaults.indexOf(entry);
			if (index !== -1) mountedDefaults.splice(index, 1);
			syncToasterDefaults();
		};
	}, []);

	useEffect(() => {
		defaultsEntryRef.current.position = position;
		defaultsEntryRef.current.options = options;
		syncToasterDefaults();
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
			hoveredKeysRef.current.clear();
			clearAllTimers();
			clearAllMaxAgeTimers();
		},
		[clearAllTimers, clearAllMaxAgeTimers],
	);

	const latest = useMemo(() => {
		for (let i = toasts.length - 1; i >= 0; i--) {
			if (!toasts[i].exiting) return toasts[i].id;
		}
		return undefined;
	}, [toasts]);

	useEffect(() => {
		latestRef.current = latest;
		if (hoveredKeysRef.current.size === 0) {
			setActiveId(latest);
		}
	}, [latest]);

	useEffect(() => {
		listRef.current = toasts;

		const toastKeys = new Set(toasts.map(timeoutKey));
		const toastIds = new Set(toasts.map((t) => t.id));
		for (const [key, timer] of timersRef.current) {
			if (!toastKeys.has(key)) {
				clearTimeout(timer);
				timersRef.current.delete(key);
			}
		}
		for (const id of handlersCache.current.keys()) {
			if (!toastIds.has(id)) handlersCache.current.delete(id);
		}

		const currentLive = toasts.filter((t) => !t.exiting);
		const liveIds = new Set(currentLive.map((t) => t.id));
		const liveToastKeys = new Map<string, string>();
		for (const toast of currentLive) {
			liveToastKeys.set(
				hoverToastKey(toast.position ?? position, toast.id),
				toast.id,
			);
		}
		const mountedToastKeys = new Set(
			toasts.map((t) => hoverToastKey(t.position ?? position, t.id)),
		);
		const mountedPositions = new Set(
			toasts.map((t) => t.position ?? position),
		);

		// Release hover locks once their toast or navigation viewport unmounts
		// (or moves position) so auto-dismiss timers cannot deadlock, while
		// preserving locks across same-node swaps during an in-flight exit.
		for (const key of [...hoveredKeysRef.current]) {
			if (key.startsWith("viewport:")) {
				const hoveredPos = key.slice("viewport:".length) as KineticPosition;
				if (!navigation || !mountedPositions.has(hoveredPos)) {
					hoveredKeysRef.current.delete(key);
				}
			} else if (navigation || !mountedToastKeys.has(key)) {
				hoveredKeysRef.current.delete(key);
			}
		}

		setSelectedIds((prev) => pruneSelectedIds(prev, currentLive, position));

		setActiveId((prev) => {
			let hoveredActive: string | undefined;
			for (const key of hoveredKeysRef.current) {
				if (key.startsWith("viewport:")) {
					const hoveredPos = key.slice("viewport:".length) as KineticPosition;
					const selectedAtPos = selectedByPosRef.current.get(hoveredPos);
					if (selectedAtPos && liveIds.has(selectedAtPos)) {
						hoveredActive = selectedAtPos;
						continue;
					}
					const posLive = currentLive.filter(
						(t) => (t.position ?? position) === hoveredPos,
					);
					const nextSelected = posLive[posLive.length - 1]?.id;
					if (nextSelected) hoveredActive = nextSelected;
				} else {
					const liveId = liveToastKeys.get(key);
					if (liveId) hoveredActive = liveId;
				}
			}
			if (hoveredActive !== undefined) return hoveredActive;
			if (prev === undefined || liveIds.has(prev)) return prev;
			return latestRef.current;
		});

		schedule(toasts);
		// Recompute every pass so `maxAge` prop changes take effect and so
		// stale timers from removed/updated toast instances are dropped.
		// Each delay is computed as `max - (now - createdAt)`, so rebuilding
		// the timer for an existing toast preserves its absolute deadline.
		clearAllMaxAgeTimers();
		scheduleMaxAge(toasts);
	}, [
		toasts,
		selectedIds,
		schedule,
		scheduleMaxAge,
		clearAllMaxAgeTimers,
		position,
		navigation,
	]);

	const enterHoverKey = useCallback(
		(hoverKey: string, toastId?: string) => {
			const wasPaused = hoveredKeysRef.current.size > 0;
			hoveredKeysRef.current.delete(hoverKey);
			hoveredKeysRef.current.add(hoverKey);
			if (toastId !== undefined) {
				setActiveId((prev) => (prev === toastId ? prev : toastId));
			}
			if (!wasPaused) clearAllTimers();
		},
		[clearAllTimers],
	);

	const leaveHoverKey = useCallback(
		(hoverKey: string) => {
			hoveredKeysRef.current.delete(hoverKey);
			if (hoveredKeysRef.current.size === 0) {
				setActiveId((prev) =>
					prev === latestRef.current ? prev : latestRef.current,
				);
				schedule(listRef.current);
				return;
			}
			let nextActive: string | undefined;
			for (const key of hoveredKeysRef.current) {
				if (key.startsWith("viewport:")) {
					const hoveredPos = key.slice("viewport:".length) as KineticPosition;
					const selId = selectedByPosRef.current.get(hoveredPos);
					if (selId) nextActive = selId;
				} else {
					const sep = key.indexOf(":");
					nextActive = sep === -1 ? key : key.slice(sep + 1);
				}
			}
			if (nextActive !== undefined) {
				setActiveId((prev) => (prev === nextActive ? prev : nextActive));
			}
		},
		[schedule],
	);

	const enterHoverRef = useRef(enterHoverKey);
	enterHoverRef.current = enterHoverKey;
	const leaveHoverRef = useRef(leaveHoverKey);
	leaveHoverRef.current = leaveHoverKey;

	const getHandlers = useCallback((toastId: string, pos: KineticPosition) => {
		const hoverKey = hoverToastKey(pos, toastId);
		const cached = handlersCache.current.get(toastId);
		if (cached && cached.hoverKey === hoverKey) return cached;

		const handlers = {
			hoverKey,
			enter: (() => {
				enterHoverRef.current(hoverKey, toastId);
			}) as MouseEventHandler<HTMLDivElement>,
			leave: (() => {
				leaveHoverRef.current(hoverKey);
			}) as MouseEventHandler<HTMLDivElement>,
			dismiss: () => dismissToast(toastId),
		};

		handlersCache.current.set(toastId, handlers);
		return handlers;
	}, []);

	const getViewportStyle = useCallback(
		(pos: KineticPosition): CSSProperties | undefined =>
			viewportStyle(pos, offset, style),
		[offset, style],
	);

	const viewportModels = deriveViewportModels({
		toasts,
		fallbackPosition: position,
		selectedIds,
		navigation,
	});

	selectedByPosRef.current.clear();
	for (const model of viewportModels) {
		if (model.selectedId) {
			selectedByPosRef.current.set(model.position, model.selectedId);
		}
	}

	const navigate = useCallback(
		(pos: KineticPosition, dir: -1 | 1) => {
			const items =
				groupToastsByPosition(listRef.current, position).get(pos) ?? [];
			const live = items.filter((toast) => !toast.exiting);
			if (live.length === 0) return;

			const prevSelected = selectedIdsRef.current[pos];
			const currentId =
				prevSelected && live.some((toast) => toast.id === prevSelected)
					? prevSelected
					: live[live.length - 1]?.id;
			const currentIndex = live.findIndex((toast) => toast.id === currentId);
			const nextIndex = Math.max(
				0,
				Math.min(live.length - 1, currentIndex + dir),
			);
			const nextId = live[nextIndex]?.id;
			if (!nextId) return;

			if (nextId !== prevSelected) {
				setSelectedIds((prev) =>
					prev[pos] === nextId ? prev : { ...prev, [pos]: nextId },
				);
			}
			if (hoveredKeysRef.current.has(`viewport:${pos}`)) {
				setActiveId((prev) => (prev === nextId ? prev : nextId));
			}
		},
		[position],
	);

	const navigateRef = useRef(navigate);
	navigateRef.current = navigate;

	const getViewportHandlers = useCallback((pos: KineticPosition) => {
		let cached = viewportHandlersCache.current.get(pos);
		if (cached) return cached;

		const hoverKey = `viewport:${pos}`;
		cached = {
			enter: (() => {
				enterHoverRef.current(hoverKey, selectedByPosRef.current.get(pos));
			}) as MouseEventHandler<HTMLDivElement>,
			leave: (() => {
				leaveHoverRef.current(hoverKey);
			}) as MouseEventHandler<HTMLDivElement>,
			clear: () => dismissPosition(pos),
			navigate: (dir) => navigateRef.current(pos, dir),
		};

		viewportHandlersCache.current.set(pos, cached);
		return cached;
	}, []);

	const viewports = viewportModels.map((model) => {
		// In navigation mode, render ONE Kinetic per viewport with a stable
		// React key so switching toasts via `<` `>` updates props on the same
		// instance and triggers Kinetic's existing morph animation, rather
		// than unmounting + remounting (which would re-render abruptly).
		if (navigation && model.selectedId) {
			const selected =
				model.items.find((toast) => toast.id === model.selectedId) ??
				model.items[model.items.length - 1];
			if (!selected) return null;
			const h = getHandlers(selected.id, model.position);
			const vh = getViewportHandlers(model.position);
			return (
				<section
					key={model.position}
					data-kinetic-viewport
					data-position={model.position}
					data-theme={theme ? resolvedTheme : undefined}
					aria-live="polite"
					style={getViewportStyle(model.position)}
				>
					<Kinetic
						key={`viewport-${model.position}`}
						id={selected.id}
						state={selected.state}
						title={selected.title}
						description={selected.description}
						position={model.pill}
						expand={model.expand}
						icon={selected.icon}
						fill={selected.fill}
						styles={selected.styles}
						button={selected.button}
						roundness={selected.roundness}
						performanceMode={selected.performanceMode}
						effects={selected.effects}
						exiting={selected.exiting}
						autoExpandDelayMs={selected.autoExpandDelayMs}
						autoCollapseDelayMs={selected.autoCollapseDelayMs}
						refreshKey={selected.instanceId}
						canExpand={
							activeId === undefined || activeId === selected.id
						}
						closeButton={closeButton}
						navIndex={model.showNav ? model.selectedIndex : undefined}
						navTotal={model.showNav ? model.live.length : undefined}
						onNavigate={vh.navigate}
						onMouseEnter={vh.enter}
						onMouseLeave={vh.leave}
						onDismiss={h.dismiss}
						onClear={vh.clear}
					/>
				</section>
			);
		}

		return (
			<section
				key={model.position}
				data-kinetic-viewport
				data-position={model.position}
				data-theme={theme ? resolvedTheme : undefined}
				aria-live="polite"
				style={getViewportStyle(model.position)}
			>
				{model.items.map((item) => {
					const h = getHandlers(item.id, model.position);
					return (
						<Kinetic
							key={item.id}
							id={item.id}
							state={item.state}
							title={item.title}
							description={item.description}
							position={model.pill}
							expand={model.expand}
							icon={item.icon}
							fill={item.fill}
							styles={item.styles}
							button={item.button}
							roundness={item.roundness}
							performanceMode={item.performanceMode}
							effects={item.effects}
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
