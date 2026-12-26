import { NavigationOrder } from "./const.js";

/**
 * A transport's own value for a trip order. The Fleet API and the vehicle number
 * the same choices differently, so a number is refused rather than guessed at.
 * @throws RangeError for anything but a `NavigationOrder`.
 */
export function trip_order<T>(values: Readonly<Record<NavigationOrder, T>>, order: NavigationOrder): T {
    if (typeof order !== "string" || !Object.hasOwn(values, order)) {
        throw new RangeError(`order must be a NavigationOrder (${Object.keys(values).join(", ")}), got ${String(order)}`);
    }
    return values[order];
}
