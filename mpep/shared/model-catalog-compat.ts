/** Only these Pi releases have been checked against the private catalog refresh hooks.
 * Keep this module independent of the SDK so tests can isolate the profile before loading Pi.
 */
export function isReviewedModelCatalogVersion(version: string): boolean {
	return version === "1.11.0" || version === "1.12.0";
}
