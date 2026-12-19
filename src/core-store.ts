export type KineticStoreListener = () => void;

export interface KineticStore<TSnapshot> {
	getSnapshot: () => readonly TSnapshot[];
	subscribe: (listener: KineticStoreListener) => () => void;
	update: (updater: (snapshot: readonly TSnapshot[]) => readonly TSnapshot[]) => void;
}

export function createKineticStore<TSnapshot>(
	initialSnapshot: readonly TSnapshot[] = [],
): KineticStore<TSnapshot> {
	let snapshot = [...initialSnapshot];
	let version = 0;
	const listeners = new Set<KineticStoreListener>();

	const emit = () => {
		const emitVersion = version;
		for (const listener of [...listeners]) {
			if (version !== emitVersion) return;
			if (!listeners.has(listener)) continue;
			listener();
		}
	};

	return {
		getSnapshot: () => snapshot,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		update: (updater) => {
			const next = updater(snapshot);
			if (Object.is(snapshot, next)) return;
			snapshot = [...next];
			version++;
			emit();
		},
	};
}
