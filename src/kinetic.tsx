import { motion } from "motion/react";
import {
	type CSSProperties,
	type FocusEventHandler,
	type MouseEventHandler,
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	BLUR_RATIO,
	DEFAULT_ROUNDNESS,
	HEADER_EXIT_MS,
	HEIGHT,
	MIN_EXPAND_RATIO,
	PILL_PADDING,
	SPRING,
	WIDTH,
} from "./constants";
import {
	ArrowRight,
	Check,
	ChevronLeft,
	ChevronRight,
	CircleAlert,
	LifeBuoy,
	LoaderCircle,
	X,
} from "./icons";
import type {
	KineticButton,
	KineticEffects,
	KineticPerformanceMode,
	KineticState,
	KineticStyles,
} from "./types";

const BODY_CLOSE_SPRING = { ...SPRING, bounce: 0 };
const INSTANT_TRANSITION = { duration: 0 };
const SWIPE_DISMISS = 30;
const SWIPE_MAX = 20;

type State = KineticState;

interface VisualEffects {
	gooey: boolean;
	blur: boolean;
}

const resolveVisualEffects = (
	performanceMode?: KineticPerformanceMode,
	effects?: KineticEffects,
): VisualEffects => {
	const defaults =
		performanceMode === "minimal"
			? { gooey: false, blur: false }
			: { gooey: true, blur: true };

	return {
		gooey: effects?.gooey ?? defaults.gooey,
		blur: effects?.blur ?? defaults.blur,
	};
};

interface View {
	title?: string;
	description?: ReactNode | string;
	state: State;
	icon?: ReactNode | null;
	styles?: KineticStyles;
	button?: KineticButton;
	fill?: string;
}

interface KineticProps {
	id: string;
	fill?: string;
	state?: State;
	title?: string;
	description?: ReactNode | string;
	position?: "left" | "center" | "right";
	expand?: "top" | "bottom";
	className?: string;
	icon?: ReactNode | null;
	styles?: KineticStyles;
	button?: KineticButton;
	roundness?: number;
	performanceMode?: KineticPerformanceMode;
	effects?: KineticEffects;
	exiting?: boolean;
	reducedMotion?: boolean;
	autoExpandDelayMs?: number;
	autoCollapseDelayMs?: number;
	canExpand?: boolean;
	interruptKey?: string;
	refreshKey?: string;
	closeButton?: boolean;
	navIndex?: number;
	navTotal?: number;
	onNavigate?: (dir: -1 | 1) => void;
	onMouseEnter?: MouseEventHandler<HTMLDivElement>;
	onMouseLeave?: MouseEventHandler<HTMLDivElement>;
	onDismiss?: () => void;
	/**
	 * Stack-level dismiss. Invoked by the inline close button when the X
	 * is replacing the disabled `>` chevron (multi-toast stack case), so a
	 * single click clears every toast in this position rather than just
	 * the currently selected one. Falls back to `onDismiss` when undefined.
	 */
	onClear?: () => void;
}

/* ---------------------------------- Icons --------------------------------- */

const STATE_ICON: Record<State, ReactNode> = {
	success: <Check />,
	loading: <LoaderCircle data-kinetic-icon="spin" aria-hidden="true" />,
	error: <X />,
	warning: <CircleAlert />,
	info: <LifeBuoy />,
	action: <ArrowRight />,
};

/* ----------------------------- Memoised Defs ------------------------------ */
const GooeyDefs = memo(function GooeyDefs({
	filterId,
	blur,
}: {
	filterId: string;
	blur: number;
}) {
	return (
		<defs>
			<filter
				id={filterId}
				x="-20%"
				y="-20%"
				width="140%"
				height="140%"
				colorInterpolationFilters="sRGB"
			>
				<feGaussianBlur in="SourceGraphic" stdDeviation={blur} result="blur" />
				<feColorMatrix
					in="blur"
					mode="matrix"
					values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -10"
					result="goo"
				/>
				<feComposite in="SourceGraphic" in2="goo" operator="atop" />
			</filter>
		</defs>
	);
});

/* ------------------------------- Component -------------------------------- */

export const Kinetic = memo(function Kinetic({
	id,
	fill,
	state = "success",
	title = state,
	description,
	position = "left",
	expand = "bottom",
	className,
	icon,
	styles,
	button,
	roundness,
	performanceMode,
	effects,
	exiting = false,
	reducedMotion = false,
	autoExpandDelayMs,
	autoCollapseDelayMs,
	canExpand,
	interruptKey,
	refreshKey,
	closeButton = false,
	navIndex,
	navTotal,
	onNavigate,
	onMouseEnter,
	onMouseLeave,
	onDismiss,
	onClear,
}: KineticProps) {
	const [synced, setSynced] = useState<{
		refreshKey: string | undefined;
		view: View;
		headerLayer: {
			current: { key: string; view: View };
			prev: { key: string; view: View } | null;
		};
	}>(() => {
		const initialView: View = {
			title,
			description,
			state,
			icon,
			styles,
			button,
			fill,
		};
		return {
			refreshKey,
			view: initialView,
			headerLayer: {
				current: {
					key: `${initialView.state}-${initialView.title}`,
					view: initialView,
				},
				prev: null,
			},
		};
	});

	let nextView: View | null = null;
	if (refreshKey === undefined) {
		const curr = synced.view;
		if (
			synced.refreshKey !== undefined ||
			!Object.is(curr.title, title) ||
			!Object.is(curr.description, description) ||
			!Object.is(curr.state, state) ||
			!Object.is(curr.icon, icon) ||
			!Object.is(curr.styles, styles) ||
			!Object.is(curr.button, button) ||
			!Object.is(curr.fill, fill)
		) {
			nextView = { title, description, state, icon, styles, button, fill };
		}
	} else if (synced.refreshKey !== refreshKey) {
		nextView = { title, description, state, icon, styles, button, fill };
	} else if (!Object.is(synced.view.fill, fill)) {
		nextView = { ...synced.view, fill };
	}

	if (nextView !== null) {
		const nextHeaderKey = `${nextView.state}-${nextView.title}`;
		const nextHeaderLayer =
			synced.headerLayer.current.key === nextHeaderKey
				? {
						prev: synced.headerLayer.prev,
						current: { key: nextHeaderKey, view: nextView },
					}
				: {
						prev: synced.headerLayer.current,
						current: { key: nextHeaderKey, view: nextView },
					};
		setSynced({
			refreshKey,
			view: nextView,
			headerLayer: nextHeaderLayer,
		});
	}

	const view = synced.view;
	const applied = synced.refreshKey;
	const headerLayer = synced.headerLayer;

	const [isExpanded, setIsExpanded] = useState(false);
	const [isPointerHovered, setIsPointerHovered] = useState(false);
	const [isFocused, setIsFocused] = useState(false);
	const isHovered = isPointerHovered || isFocused;
	const [ready, setReady] = useState(false);
	const [pillWidth, setPillWidth] = useState(0);
	const [contentHeight, setContentHeight] = useState(0);
	const hasDesc = Boolean(view.description) || Boolean(view.button);
	const isLoading = view.state === "loading";
	const allowExpand = isLoading
		? false
		: (canExpand ?? (!interruptKey || interruptKey === id));
	const open = hasDesc && isExpanded && !isLoading && !exiting && allowExpand;

	const rawInstanceUid = useId();
	const filterId = useMemo(
		() => `kinetic-gooey-${rawInstanceUid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
		[rawInstanceUid],
	);
	const resolvedRoundness = Math.max(0, roundness ?? DEFAULT_ROUNDNESS);
	const visualEffects = resolveVisualEffects(performanceMode, effects);
	const gooeyBlur = visualEffects.gooey ? resolvedRoundness * BLUR_RATIO : 0;
	const headerBlur = visualEffects.blur ? "6px" : "0px";

	const headerRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const headerExitRef = useRef<number | null>(null);
	const autoExpandRef = useRef<number | null>(null);
	const autoCollapseRef = useRef<number | null>(null);
	const pointerHoveredRef = useRef(false);

	/* ------------------------------ Measurements ------------------------------ */

	const innerRef = useRef<HTMLDivElement>(null);

	const headerPadRef = useRef<number | null>(null);

	const pillRoRef = useRef<ResizeObserver | null>(null);
	const pillRafRef = useRef(0);
	const pillObservedRef = useRef<Element | null>(null);
	const contentRoRef = useRef<ResizeObserver | null>(null);
	const contentRafRef = useRef(0);
	const contentObservedRef = useRef<Element | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: headerLayer.current.key is used to force a re-render
	useLayoutEffect(() => {
		const el = innerRef.current;
		const header = headerRef.current;
		if (!el || !header) return;
		if (headerPadRef.current === null) {
			const cs = getComputedStyle(header);
			headerPadRef.current =
				parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
		}
		const px = headerPadRef.current;
		const measure = () => {
			const w = el.scrollWidth + px + PILL_PADDING;
			if (w > PILL_PADDING) {
				setPillWidth((prev) => (prev === w ? prev : w));
			}
		};
		measure();

		if (!pillRoRef.current) {
			pillRoRef.current = new ResizeObserver(() => {
				cancelAnimationFrame(pillRafRef.current);
				pillRafRef.current = requestAnimationFrame(() => {
					const inner = innerRef.current;
					const pad = headerPadRef.current ?? 0;
					if (!inner) return;
					const w = inner.scrollWidth + pad + PILL_PADDING;
					if (w > PILL_PADDING) {
						setPillWidth((prev) => (prev === w ? prev : w));
					}
				});
			});
		}

		if (pillObservedRef.current !== el) {
			if (pillObservedRef.current) {
				pillRoRef.current.unobserve(pillObservedRef.current);
			}
			pillRoRef.current.observe(el);
			pillObservedRef.current = el;
		}
	}, [headerLayer.current.key]);

	useEffect(() => {
		return () => {
			cancelAnimationFrame(pillRafRef.current);
			pillRoRef.current?.disconnect();
			pillRoRef.current = null;
			pillObservedRef.current = null;
			cancelAnimationFrame(contentRafRef.current);
			contentRoRef.current?.disconnect();
			contentRoRef.current = null;
			contentObservedRef.current = null;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure height synchronously when description or button swaps
	useLayoutEffect(() => {
		if (!hasDesc) {
			if (contentObservedRef.current && contentRoRef.current) {
				contentRoRef.current.unobserve(contentObservedRef.current);
				contentObservedRef.current = null;
			}
			setContentHeight((prev) => (prev === 0 ? prev : 0));
			return;
		}
		const el = contentRef.current;
		if (!el) return;
		const measure = () => {
			const h = el.scrollHeight;
			setContentHeight((prev) => (prev === h ? prev : h));
		};
		measure();

		if (!contentRoRef.current) {
			contentRoRef.current = new ResizeObserver(() => {
				cancelAnimationFrame(contentRafRef.current);
				contentRafRef.current = requestAnimationFrame(() => {
					const node = contentRef.current;
					if (!node) return;
					const h = node.scrollHeight;
					setContentHeight((prev) => (prev === h ? prev : h));
				});
			});
		}

		if (contentObservedRef.current !== el) {
			if (contentObservedRef.current) {
				contentRoRef.current.unobserve(contentObservedRef.current);
			}
			contentRoRef.current.observe(el);
			contentObservedRef.current = el;
		}
	}, [hasDesc, applied, view.description, view.button]);

	useEffect(() => {
		const raf = requestAnimationFrame(() => setReady(true));
		return () => cancelAnimationFrame(raf);
	}, []);

	useEffect(() => {
		if (!headerLayer.prev) return;
		if (headerExitRef.current) {
			clearTimeout(headerExitRef.current);
		}
		headerExitRef.current = window.setTimeout(() => {
			headerExitRef.current = null;
			setSynced((curr) =>
				curr.headerLayer.prev === null
					? curr
					: { ...curr, headerLayer: { ...curr.headerLayer, prev: null } },
			);
		}, HEADER_EXIT_MS);
		return () => {
			if (headerExitRef.current) {
				clearTimeout(headerExitRef.current);
				headerExitRef.current = null;
			}
		};
	}, [headerLayer.prev]);

	/* ----------------------------- Auto expand/collapse ----------------------- */

	const clearAutopilotTimers = useCallback(() => {
		if (autoExpandRef.current) {
			clearTimeout(autoExpandRef.current);
			autoExpandRef.current = null;
		}
		if (autoCollapseRef.current) {
			clearTimeout(autoCollapseRef.current);
			autoCollapseRef.current = null;
		}
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: applied is used to force a re-render
	useEffect(() => {
		clearAutopilotTimers();

		if (!hasDesc || exiting || !allowExpand) {
			setIsExpanded(false);
			return;
		}

		if (pointerHoveredRef.current) {
			setIsExpanded(true);
			return;
		}

		if (autoExpandDelayMs == null && autoCollapseDelayMs == null) {
			setIsExpanded(false);
			return;
		}

		const expandDelay = autoExpandDelayMs ?? 0;
		const collapseDelay = autoCollapseDelayMs ?? 0;

		if (autoCollapseDelayMs != null && expandDelay >= collapseDelay) {
			setIsExpanded(false);
			return;
		}

		if (expandDelay > 0) {
			autoExpandRef.current = window.setTimeout(
				() => setIsExpanded(true),
				expandDelay,
			);
		} else {
			setIsExpanded(true);
		}

		if (collapseDelay > 0) {
			autoCollapseRef.current = window.setTimeout(() => {
				if (!pointerHoveredRef.current) {
					setIsExpanded(false);
				}
			}, collapseDelay);
		}

		return clearAutopilotTimers;
	}, [
		autoCollapseDelayMs,
		autoExpandDelayMs,
		hasDesc,
		allowExpand,
		exiting,
		applied,
		clearAutopilotTimers,
	]);

	/* ------------------------------ Derived values ---------------------------- */

	const showNav = navTotal !== undefined && navTotal > 1;
	const isLast =
		navIndex !== undefined &&
		navTotal !== undefined &&
		navIndex >= navTotal - 1;
	const canDismiss = Boolean(closeButton && onDismiss);
	// The X replaces the disabled `>` chevron when navigating, or stands alone
	// in the right cluster when there is no nav stack.
	const showInlineClose = canDismiss && (!showNav || isLast);
	const showRightCluster = showNav || canDismiss;
	// Pill grows only while hovered/focused so default state stays compact.
	// 50 fits the two-button nav cluster (or `<` + close); 28 fits a solo close.
	const rightClusterWidth = showNav ? 50 : 28;
	const minExpanded = HEIGHT * MIN_EXPAND_RATIO;
	const rawExpanded = hasDesc
		? Math.max(minExpanded, HEIGHT + contentHeight)
		: minExpanded;

	const frozenExpandedRef = useRef(rawExpanded);
	if (open) {
		frozenExpandedRef.current = rawExpanded;
	}

	const contentGap = open && !visualEffects.gooey ? 6 : 0;
	const expanded = (open ? rawExpanded : frozenExpandedRef.current) + contentGap;
	const svgHeight = hasDesc ? Math.max(expanded, minExpanded) : HEIGHT;
	const expandedContent = Math.max(0, expanded - HEIGHT - contentGap);
	const navExtra =
		isHovered && showRightCluster ? rightClusterWidth : 0;
	const resolvedPillWidth = Math.max(pillWidth || HEIGHT, HEIGHT) + navExtra;
	const pillHeight = HEIGHT + gooeyBlur * 3;

	const pillX =
		position === "right"
			? WIDTH - resolvedPillWidth
			: position === "center"
				? (WIDTH - resolvedPillWidth) / 2
				: 0;

	/* ------------------------------- Memoised animate targets ----------------- */

	const pillAnimate = useMemo(
		() => ({
			x: pillX,
			width: resolvedPillWidth,
			height: open ? pillHeight : HEIGHT,
		}),
		[pillX, resolvedPillWidth, open, pillHeight],
	);

	const bodyAnimate = useMemo(
		() => ({
			y: HEIGHT + contentGap,
			height: open ? expandedContent : 0,
			opacity: open ? 1 : 0,
		}),
		[open, expandedContent, contentGap],
	);

	const bodyTransition = reducedMotion
		? INSTANT_TRANSITION
		: open
			? SPRING
			: BODY_CLOSE_SPRING;

	const pillTransition =
		reducedMotion || !ready ? INSTANT_TRANSITION : SPRING;

	const viewBox = `0 0 ${WIDTH} ${svgHeight}`;

	const canvasStyle = useMemo<CSSProperties | undefined>(
		() =>
			visualEffects.gooey ? { filter: `url(#${filterId})` } : undefined,
		[filterId, visualEffects.gooey],
	);

	const shapeStyle = useMemo<CSSProperties | undefined>(
		() => (view.fill ? { fill: view.fill } : undefined),
		[view.fill],
	);

	/* ------------------------------- Inline styles ---------------------------- */

	const rootStyle = useMemo<CSSProperties & Record<string, string>>(
		() => ({
			"--_h": `${open ? expanded : HEIGHT}px`,
			"--_pw": `${resolvedPillWidth}px`,
			"--_px": `${pillX}px`,
			"--_ht": "translateY(0px) scale(1)",
			"--_co": `${open ? 1 : 0}`,
			"--_cg": `${contentGap}px`,
			"--_hb": headerBlur,
		}),
		[open, expanded, resolvedPillWidth, pillX, contentGap, headerBlur],
	);

	/* -------------------------------- Handlers -------------------------------- */

	const handleEnter: MouseEventHandler<HTMLDivElement> = useCallback(
		(e) => {
			pointerHoveredRef.current = true;
			clearAutopilotTimers();
			setIsPointerHovered(true);
			onMouseEnter?.(e);
			if (hasDesc && !exiting && allowExpand) setIsExpanded(true);
		},
		[allowExpand, clearAutopilotTimers, exiting, hasDesc, onMouseEnter],
	);

	const syncFocusedWithin = useCallback(() => {
		const el = rootRef.current;
		if (
			el &&
			typeof document !== "undefined" &&
			"activeElement" in document &&
			(!document.activeElement || !el.contains(document.activeElement))
		) {
			setIsFocused(false);
		}
	}, []);

	const handleLeave: MouseEventHandler<HTMLDivElement> = useCallback(
		(e) => {
			pointerHoveredRef.current = false;
			clearAutopilotTimers();
			setIsPointerHovered(false);
			syncFocusedWithin();
			onMouseLeave?.(e);
			setIsExpanded(false);
		},
		[clearAutopilotTimers, onMouseLeave, syncFocusedWithin],
	);

	const handleFocus: FocusEventHandler<HTMLDivElement> = useCallback(() => {
		setIsFocused(true);
	}, []);

	const handleBlur: FocusEventHandler<HTMLDivElement> = useCallback((e) => {
		// Only reset when focus actually leaves the subtree; tabbing between
		// the close button and chevrons should not toggle the right cluster.
		if (
			e.currentTarget instanceof Node &&
			e.relatedTarget instanceof Node &&
			e.currentTarget.contains(e.relatedTarget)
		) {
			return;
		}
		setIsFocused(false);
	}, []);

	/* -------------------------------- Swipe ----------------------------------- */

	const rootRef = useRef<HTMLDivElement>(null);
	const pointerStartRef = useRef<number | null>(null);
	const pointerIdRef = useRef<number | null>(null);
	const swipeDismissRef = useRef<(() => void) | undefined>(undefined);

	const swipeHandlersRef = useRef<{
		onMove: (e: PointerEvent) => void;
		onUp: (e: PointerEvent) => void;
		onCancel: (e?: PointerEvent) => void;
	} | null>(null);

	const cleanupSwipe = useCallback(() => {
		const el = rootRef.current;
		const h = swipeHandlersRef.current;
		const pointerId = pointerIdRef.current;
		if (pointerId === null && pointerStartRef.current === null) return;
		pointerStartRef.current = null;
		pointerIdRef.current = null;
		swipeDismissRef.current = undefined;
		if (!el || !h) return;
		el.removeAttribute("data-swiping");
		el.style.transform = "";
		el.removeEventListener("pointermove", h.onMove);
		el.removeEventListener("pointerup", h.onUp);
		el.removeEventListener("pointercancel", h.onCancel);
		el.removeEventListener("lostpointercapture", h.onCancel);
		if (pointerId !== null && el.hasPointerCapture?.(pointerId)) {
			el.releasePointerCapture(pointerId);
		}
	}, []);

	if (!swipeHandlersRef.current) {
		const handlers = {
			onMove: (e: PointerEvent) => {
				const el = rootRef.current;
				if (
					pointerStartRef.current === null ||
					!el ||
					(pointerIdRef.current !== null && e.pointerId !== pointerIdRef.current)
				) {
					return;
				}
				const dy = e.clientY - pointerStartRef.current;
				if (dy === 0) return;
				el.setAttribute("data-swiping", "true");
				const sign = dy > 0 ? 1 : -1;
				const clamped = Math.min(Math.abs(dy), SWIPE_MAX) * sign;
				el.style.transform = `translate3d(0, ${clamped}px, 0)`;
			},
			onUp: (e: PointerEvent) => {
				if (
					pointerStartRef.current === null ||
					(pointerIdRef.current !== null && e.pointerId !== pointerIdRef.current)
				) {
					return;
				}
				const dy = e.clientY - pointerStartRef.current;
				const dismissTarget = swipeDismissRef.current;
				cleanupSwipe();
				if (Math.abs(dy) > SWIPE_DISMISS) {
					dismissTarget?.();
				}
			},
			onCancel: (e?: PointerEvent) => {
				if (
					e &&
					pointerIdRef.current !== null &&
					e.pointerId !== pointerIdRef.current
				) {
					return;
				}
				cleanupSwipe();
			},
		};
		swipeHandlersRef.current = handlers;
	}

	// Clear stale focus state if a focused child button or nav control unmounts.
	// biome-ignore lint/correctness/useExhaustiveDependencies: button and nav controls can unmount while focused
	useEffect(() => {
		if (isFocused) syncFocusedWithin();
	}, [
		applied,
		view.button,
		showRightCluster,
		showNav,
		showInlineClose,
		isFocused,
		syncFocusedWithin,
	]);

	// Cancel any active swipe if the displayed toast changes or starts exiting.
	// biome-ignore lint/correctness/useExhaustiveDependencies: id, refreshKey, and exiting must cancel active swipes
	useLayoutEffect(() => cleanupSwipe, [id, refreshKey, exiting, cleanupSwipe]);

	const handleButtonClick = useCallback(
		(e: React.MouseEvent<HTMLButtonElement>) => {
			e.preventDefault();
			e.stopPropagation();
			view.button?.onClick();
		},
		[view.button],
	);

	const handlePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			if (exiting || !onDismiss || pointerStartRef.current !== null) return;
			const target = e.target as HTMLElement;
			if (target.closest("[data-kinetic-button]")) return;
			if (target.closest("[data-kinetic-close]")) return;
			if (target.closest("[data-kinetic-nav]")) return;
			pointerStartRef.current = e.clientY;
			pointerIdRef.current = e.pointerId;
			swipeDismissRef.current = onDismiss;
			e.currentTarget.setPointerCapture(e.pointerId);
			const el = rootRef.current;
			const h = swipeHandlersRef.current;
			if (el && h) {
				el.addEventListener("pointermove", h.onMove, { passive: true });
				el.addEventListener("pointerup", h.onUp, { passive: true });
				el.addEventListener("pointercancel", h.onCancel, { passive: true });
				el.addEventListener("lostpointercapture", h.onCancel, { passive: true });
			}
		},
		[exiting, onDismiss],
	);

	/* --------------------------------- Render --------------------------------- */

	if (nextView !== null) return null;

	return (
		<div
			ref={rootRef}
			data-kinetic-toast
			data-ready={ready}
			data-expanded={open}
			data-hovered={isHovered}
			data-exiting={exiting}
			data-edge={expand}
			data-position={position}
			data-state={view.state}
			data-gooey={visualEffects.gooey}
			data-blur={visualEffects.blur}
			className={className}
			style={rootStyle}
			onMouseEnter={handleEnter}
			onMouseLeave={handleLeave}
			onFocus={handleFocus}
			onBlur={handleBlur}
			onPointerDown={handlePointerDown}
		>
			<div data-kinetic-canvas data-edge={expand} style={canvasStyle}>
				<svg data-kinetic-svg width={WIDTH} height={svgHeight} viewBox={viewBox}>
					<title>Kinetic Notification</title>
					{visualEffects.gooey && (
						<GooeyDefs filterId={filterId} blur={gooeyBlur} />
					)}
					<motion.rect
						data-kinetic-pill
						rx={resolvedRoundness}
						ry={resolvedRoundness}
						style={shapeStyle}
						initial={false}
						animate={pillAnimate}
						transition={pillTransition}
					/>
					<motion.rect
						data-kinetic-body
						width={WIDTH}
						rx={resolvedRoundness}
						ry={resolvedRoundness}
						style={shapeStyle}
						initial={false}
						animate={bodyAnimate}
						transition={bodyTransition}
					/>
				</svg>
			</div>

			<div ref={headerRef} data-kinetic-header data-edge={expand}>
				<div data-kinetic-header-stack>
					<div
						ref={innerRef}
						key={headerLayer.current.key}
						data-kinetic-header-inner
						data-layer="current"
					>
						<div
							data-kinetic-badge
							data-state={headerLayer.current.view.state}
							className={headerLayer.current.view.styles?.badge}
						>
							{headerLayer.current.view.icon ??
								STATE_ICON[headerLayer.current.view.state]}
						</div>
						<span
							data-kinetic-title
							data-state={headerLayer.current.view.state}
							className={headerLayer.current.view.styles?.title}
						>
							{headerLayer.current.view.title}
						</span>
					</div>
					{headerLayer.prev && (
						<div
							key={headerLayer.prev.key}
							data-kinetic-header-inner
							data-layer="prev"
							data-exiting="true"
						>
							<div
								data-kinetic-badge
								data-state={headerLayer.prev.view.state}
								className={headerLayer.prev.view.styles?.badge}
							>
								{headerLayer.prev.view.icon ??
									STATE_ICON[headerLayer.prev.view.state]}
							</div>
							<span
								data-kinetic-title
								data-state={headerLayer.prev.view.state}
								className={headerLayer.prev.view.styles?.title}
							>
								{headerLayer.prev.view.title}
							</span>
						</div>
					)}
				</div>
				{showRightCluster && (
					<div data-kinetic-nav>
						{showNav && (
							<button
								type="button"
								disabled={navIndex === 0}
								aria-label="Previous notification"
								onClick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									if (navIndex !== 0) onNavigate?.(-1);
								}}
							>
								<ChevronLeft />
							</button>
						)}
						{showInlineClose ? (
							<button
								type="button"
								data-kinetic-close
								aria-label={
									showNav
										? "Close all notifications"
										: "Close notification"
								}
								onClick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									// In the stack case the X replaces a disabled `>`
									// chevron, so it clears the whole position rather
									// than dismissing just the selected toast. Solo
									// close (no nav) keeps single-toast semantics.
									if (showNav && onClear) {
										onClear();
									} else {
										onDismiss?.();
									}
								}}
							>
								<X />
							</button>
						) : (
							<button
								type="button"
								disabled={isLast}
								aria-label="Next notification"
								onClick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									if (!isLast) onNavigate?.(1);
								}}
							>
								<ChevronRight />
							</button>
						)}
					</div>
				)}
			</div>

			{hasDesc && (
				<div data-kinetic-content data-edge={expand} data-visible={open}>
					<div
						ref={contentRef}
						data-kinetic-description
						className={view.styles?.description}
					>
						{view.description}
						{view.button && (
							<button
								type="button"
								data-kinetic-button
								data-state={view.state}
								className={view.styles?.button}
								onClick={handleButtonClick}
							>
								{view.button.title}
							</button>
						)}
					</div>
				</div>
			)}
		</div>
	);
});
