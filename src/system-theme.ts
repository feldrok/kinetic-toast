export type KineticResolvedTheme = "light" | "dark";

const prefersDarkQuery = "(prefers-color-scheme: dark)";
const prefersReducedMotionQuery = "(prefers-reduced-motion: reduce)";

export const getSystemThemeSnapshot = (): KineticResolvedTheme => {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return "light";
	}
	return window.matchMedia(prefersDarkQuery).matches ? "dark" : "light";
};

export const subscribeSystemTheme = (listener: () => void) => {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return () => {};
	}

	const media = window.matchMedia(prefersDarkQuery);
	media.addEventListener("change", listener);
	return () => media.removeEventListener("change", listener);
};

export const getReducedMotionSnapshot = (): boolean => {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return false;
	}
	return window.matchMedia(prefersReducedMotionQuery).matches;
};

export const subscribeReducedMotion = (listener: () => void) => {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return () => {};
	}

	const media = window.matchMedia(prefersReducedMotionQuery);
	media.addEventListener("change", listener);
	return () => media.removeEventListener("change", listener);
};
