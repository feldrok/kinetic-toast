import { motion } from "motion/react";
import {
	type CSSProperties,
	type FocusEventHandler,
	type MouseEventHandler,
	memo,
	type ReactNode,
	type TransitionEventHandler,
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
	SWAP_COLLAPSE_MS,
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
import type { KineticButton, KineticState, KineticStyles } from "./types";

const BODY_CLOSE_SPRING = { ...SPRING, bounce: 0 };
const INSTANT_TRANSITION = { duration: 0 };
const SWIPE_DISMISS = 30;
const SWIPE_MAX = 20;

type State = KineticState;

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
	const next: View = useMemo(
		() => ({ title, description, state, icon, styles, button, fill }),
		[title, description, state, icon, styles, button, fill],
	);

	const [view, setView] = useState<View>(next);
	const [applied, setApplied] = useState(refreshKey);
	const [isExpanded, setIsExpanded] = useState(false);
	const [isPointerHovered, setIsPointerHovered] = useState(false);
	const [isFocused, setIsFocused] = useState(false);
	const pointerHoveredRef = useRef(false);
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

	const headerKey = `${view.state}-${view.title}`;
	const rawInstanceUid = useId();
	const filterId = useMemo(
		() => `kinetic-gooey-${rawInstanceUid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
		[rawInstanceUid],
	);
	const resolvedRoundness = Math.max(0, roundness ?? DEFAULT_ROUNDNESS);
	const blur = resolvedRoundness * BLUR_RATIO;

	const headerRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const headerExitRef = useRef<number | null>(null);
	const autoExpandRef = useRef<number | null>(null);
	const autoCollapseRef = useRef<number | null>(null);
	const swapTimerRef = useRef<number | null>(null);
	const lastRefreshKeyRef = useRef(refreshKey);
	const pendingRef = useRef<{ key?: string; payload: View } | null>(null);
	const [headerLayer, setHeaderLayer] = useState<{
		current: { key: string; view: View };
		prev: { key: string; view: View } | null;
	}>(() => ({ current: { key: headerKey, view }, prev: null }));

	let headerLayerChanged = false;
	if (headerLayer.current.key !== headerKey) {
		headerLayerChanged = true;
		setHeaderLayer({
			prev: headerLayer.current,
			current: { key: headerKey, view },
		});
	} else if (headerLayer.current.view !== view) {
		headerLayerChanged = true;
		setHeaderLayer({
			prev: headerLayer.prev,
			current: { key: headerKey, view },
		});
	}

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
			setHeaderLayer((state) =>
				state.prev === null ? state : { ...state, prev: null },
			);
		}, HEADER_EXIT_MS);
		return () => {
			if (headerExitRef.current) {
				clearTimeout(headerExitRef.current);
				headerExitRef.current = null;
			}
		};
	}, [headerLayer.prev]);

	/* ----------------------------- Sync fill ---------------------------------- */

	useEffect(() => {
		setView((prev) => (prev.fill === fill ? prev : { ...prev, fill }));
	}, [fill]);

	/* ----------------------------- Refresh logic ------------------------------ */

	useEffect(() => {
		if (refreshKey === undefined) {
			if (swapTimerRef.current !== null) {
				clearTimeout(swapTimerRef.current);
				swapTimerRef.current = null;
			}
			setView(next);
			setApplied(undefined);
			pendingRef.current = null;
			lastRefreshKeyRef.current = refreshKey;
			return;
		}

		if (lastRefreshKeyRef.current === refreshKey) return;
		lastRefreshKeyRef.current = refreshKey;

		if (swapTimerRef.current) {
			clearTimeout(swapTimerRef.current);
			swapTimerRef.current = null;
		}

		if (open) {
			pendingRef.current = { key: refreshKey, payload: next };
			setIsExpanded(false);
			swapTimerRef.current = window.setTimeout(() => {
				swapTimerRef.current = null;
				const pending = pendingRef.current;
				if (!pending) return;
				setView(pending.payload);
				setApplied(pending.key);
				pendingRef.current = null;
			}, SWAP_COLLAPSE_MS);
		} else {
			pendingRef.current = null;
			setView(next);
			setApplied(refreshKey);
			const nextHasDesc = Boolean(next.description) || Boolean(next.button);
			const nextAllowExpand =
				next.state === "loading"
					? false
					: (canExpand ?? (!interruptKey || interruptKey === id));
			if (pointerHoveredRef.current && nextHasDesc && !exiting && nextAllowExpand) {
				setIsExpanded(true);
			}
		}
	}, [open, refreshKey, next, exiting, canExpand, interruptKey, id]);

	useEffect(
		() => () => {
			if (swapTimerRef.current !== null) {
				clearTimeout(swapTimerRef.current);
				swapTimerRef.current = null;
			}
		},
		[],
	);

	/* ----------------------------- Auto expand/collapse ----------------------- */

	const clearAutopilot = useCallback(() => {
		if (autoExpandRef.current !== null) clearTimeout(autoExpandRef.current);
		if (autoCollapseRef.current !== null) clearTimeout(autoCollapseRef.current);
		autoExpandRef.current = null;
		autoCollapseRef.current = null;
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: applied restarts autopilot after a toast swap
	useEffect(() => {
		clearAutopilot();

		if (!hasDesc || exiting || !allowExpand) {
			setIsExpanded(false);
			return;
		}

		if (pointerHoveredRef.current) {
			// Keep the current toast collapsed until its replacement has been applied.
			if (!pendingRef.current) setIsExpanded(true);
			return;
		}

		const expandDelay = autoExpandDelayMs ?? 0;
		if (
			(autoExpandDelayMs == null && autoCollapseDelayMs == null) ||
			(autoCollapseDelayMs != null && expandDelay >= autoCollapseDelayMs)
		) {
			setIsExpanded(false);
			return;
		}

		if (expandDelay > 0) {
			autoExpandRef.current = window.setTimeout(() => {
				autoExpandRef.current = null;
				setIsExpanded(true);
			}, expandDelay);
		} else {
			setIsExpanded(true);
		}

		if (autoCollapseDelayMs != null) {
			autoCollapseRef.current = window.setTimeout(() => {
				autoCollapseRef.current = null;
				if (!pointerHoveredRef.current) setIsExpanded(false);
			}, autoCollapseDelayMs);
		}

		return clearAutopilot;
	}, [
		autoCollapseDelayMs,
		autoExpandDelayMs,
		hasDesc,
		allowExpand,
		exiting,
		applied,
		clearAutopilot,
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

	const expanded = open ? rawExpanded : frozenExpandedRef.current;
	const svgHeight = hasDesc ? Math.max(expanded, minExpanded) : HEIGHT;
	const expandedContent = Math.max(0, expanded - HEIGHT);
	const navExtra =
		isHovered && showRightCluster ? rightClusterWidth : 0;
	const resolvedPillWidth = Math.max(pillWidth || HEIGHT, HEIGHT) + navExtra;
	const pillHeight = HEIGHT + blur * 3;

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
			height: open ? expandedContent : 0,
			opacity: open ? 1 : 0,
		}),
		[open, expandedContent],
	);

	const bodyTransition = reducedMotion
		? INSTANT_TRANSITION
		: open
			? SPRING
			: BODY_CLOSE_SPRING;

	const pillTransition =
		reducedMotion || !ready ? INSTANT_TRANSITION : SPRING;

	const viewBox = `0 0 ${WIDTH} ${svgHeight}`;

	const canvasStyle = useMemo<CSSProperties>(
		() => ({ filter: `url(#${filterId})` }),
		[filterId],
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
			"--_ht": `translateY(${open ? (expand === "bottom" ? 3 : -3) : 0}px) scale(${open ? 0.9 : 1})`,
			"--_co": `${open ? 1 : 0}`,
		}),
		[open, expanded, resolvedPillWidth, pillX, expand],
	);

	/* -------------------------------- Handlers -------------------------------- */

	const handleEnter: MouseEventHandler<HTMLDivElement> = useCallback(
		(e) => {
			pointerHoveredRef.current = true;
			setIsPointerHovered(true);
			clearAutopilot();
			onMouseEnter?.(e);
			if (hasDesc && !exiting && allowExpand) setIsExpanded(true);
		},
		[allowExpand, clearAutopilot, exiting, hasDesc, onMouseEnter],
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
			setIsPointerHovered(false);
			clearAutopilot();
			syncFocusedWithin();
			onMouseLeave?.(e);
			setIsExpanded(false);
		},
		[clearAutopilot, onMouseLeave, syncFocusedWithin],
	);

	const handleFocus: FocusEventHandler<HTMLDivElement> = useCallback(() => {
		setIsFocused(true);
	}, []);

	const handleBlur: FocusEventHandler<HTMLDivElement> = useCallback((e) => {
		if (
			e.currentTarget instanceof Node &&
			e.relatedTarget instanceof Node &&
			e.currentTarget.contains(e.relatedTarget)
		) {
			return;
		}
		setIsFocused(false);
	}, []);

	const handleTransitionEnd: TransitionEventHandler<HTMLDivElement> =
		useCallback(
			(e) => {
				if (e.propertyName !== "height" && e.propertyName !== "transform")
					return;
				if (open) return;
				const pending = pendingRef.current;
				if (!pending) return;
				if (swapTimerRef.current) {
					clearTimeout(swapTimerRef.current);
					swapTimerRef.current = null;
				}
				setView(pending.payload);
				setApplied(pending.key);
				pendingRef.current = null;
			},
			[open],
		);

	/* -------------------------------- Swipe ----------------------------------- */

	const rootRef = useRef<HTMLDivElement>(null);
	const pointerStartRef = useRef<number | null>(null);
	const pointerIdRef = useRef<number | null>(null);
	const swipeDismissRef = useRef<(() => void) | undefined>(undefined);

	const swipeHandlersRef = useRef<{
		onMove: (e: PointerEvent) => void;
		onUp: (e: PointerEvent) => void;
		onCancel: (e: PointerEvent) => void;
	} | null>(null);

	const cleanupSwipe = useCallback(() => {
		const el = rootRef.current;
		const h = swipeHandlersRef.current;
		const pointerId = pointerIdRef.current;
		if (pointerId === null) return;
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
		if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
	}, []);

	if (!swipeHandlersRef.current) {
		const handlers = {
			onMove: (e: PointerEvent) => {
				const el = rootRef.current;
				const start = pointerStartRef.current;
				if (!el || e.pointerId !== pointerIdRef.current || start === null) return;
				const dy = e.clientY - start;
				if (dy === 0) return;
				el.setAttribute("data-swiping", "true");
				const sign = dy > 0 ? 1 : -1;
				const clamped = Math.min(Math.abs(dy), SWIPE_MAX) * sign;
				el.style.transform = `translate3d(0, ${clamped}px, 0)`;
			},
			onUp: (e: PointerEvent) => {
				const start = pointerStartRef.current;
				if (e.pointerId !== pointerIdRef.current || start === null) return;
				const dy = e.clientY - start;
				const dismiss = swipeDismissRef.current;
				cleanupSwipe();
				if (Math.abs(dy) > SWIPE_DISMISS) dismiss?.();
			},
			onCancel: (e: PointerEvent) => {
				if (e.pointerId === pointerIdRef.current) cleanupSwipe();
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

	// biome-ignore lint/correctness/useExhaustiveDependencies: a toast switch or exit cancels an in-progress swipe
	useLayoutEffect(() => cleanupSwipe, [cleanupSwipe, id, refreshKey, exiting]);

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
			if (exiting || !onDismiss || pointerIdRef.current !== null) return;
			const target = e.target as HTMLElement;
			if (target.closest("[data-kinetic-button]")) return;
			if (target.closest("[data-kinetic-close]")) return;
			if (target.closest("[data-kinetic-nav]")) return;
			e.currentTarget.setPointerCapture(e.pointerId);
			pointerStartRef.current = e.clientY;
			pointerIdRef.current = e.pointerId;
			swipeDismissRef.current = onDismiss;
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

	if (headerLayerChanged) return null;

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
			className={className}
			style={rootStyle}
			onMouseEnter={handleEnter}
			onMouseLeave={handleLeave}
			onFocus={handleFocus}
			onBlur={handleBlur}
			onTransitionEnd={handleTransitionEnd}
			onPointerDown={handlePointerDown}
		>
			<div data-kinetic-canvas data-edge={expand} style={canvasStyle}>
				<svg data-kinetic-svg width={WIDTH} height={svgHeight} viewBox={viewBox}>
					<title>Kinetic Notification</title>
					<GooeyDefs filterId={filterId} blur={blur} />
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
						y={HEIGHT}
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
