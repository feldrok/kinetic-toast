import { expect, mock, test } from "bun:test";
import { createKineticStore } from "../src/core-store";

test("a re-entrant update delivers the latest snapshot once to each subscriber", () => {
	const store = createKineticStore<number>();
	const firstSnapshots: (readonly number[])[] = [];
	const secondSnapshots: (readonly number[])[] = [];

	store.subscribe(() => {
		const snapshot = store.getSnapshot();
		firstSnapshots.push(snapshot);
		if (snapshot.length === 1) {
			store.update((prev) => [...prev, 2]);
		}
	});
	store.subscribe(() => {
		secondSnapshots.push(store.getSnapshot());
	});

	store.update(() => [1]);

	const latest = store.getSnapshot();
	expect(latest).toEqual([1, 2]);
	expect(firstSnapshots).toEqual([[1], [1, 2]]);
	expect(secondSnapshots).toEqual([[1, 2]]);
	expect(firstSnapshots[1]).toBe(latest);
	expect(secondSnapshots[0]).toBe(latest);
});

test("a listener added during an update first runs on the next update", () => {
	const store = createKineticStore<number>();
	const secondListener = mock(() => {});

	store.subscribe(() => {
		if (store.getSnapshot().length === 1) {
			store.subscribe(secondListener);
		}
	});

	store.update(() => [1]);
	expect(secondListener).toHaveBeenCalledTimes(0);

	store.update((prev) => [...prev, 2]);
	expect(secondListener).toHaveBeenCalledTimes(1);
});

test("a listener removed during an update is skipped", () => {
	const store = createKineticStore<number>();
	const secondListener = mock(() => {});

	store.subscribe(() => unsubscribeSecond());
	const unsubscribeSecond = store.subscribe(secondListener);

	store.update(() => [1]);

	expect(secondListener).toHaveBeenCalledTimes(0);
});

test("an update that returns the current snapshot keeps its reference and skips listeners", () => {
	const store = createKineticStore([1]);
	const listener = mock(() => {});
	store.subscribe(listener);
	const snapshot = store.getSnapshot();

	store.update((prev) => prev);

	expect(store.getSnapshot()).toBe(snapshot);
	expect(listener).toHaveBeenCalledTimes(0);
});

test("updates notify subscribed listeners until they unsubscribe", () => {
	const store = createKineticStore([1]);
	const listener = mock(() => store.getSnapshot());
	const unsubscribe = store.subscribe(listener);

	expect(listener).toHaveBeenCalledTimes(0);
	store.update((prev) => [...prev, 2]);
	expect(listener).toHaveBeenCalledTimes(1);
	expect(listener).toHaveReturnedWith([1, 2]);

	unsubscribe();
	store.update((prev) => [...prev, 3]);
	expect(listener).toHaveBeenCalledTimes(1);
	expect(store.getSnapshot()).toEqual([1, 2, 3]);
});
