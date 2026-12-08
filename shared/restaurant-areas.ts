export const RESTAURANT_AREAS = {
  cityu: "城大及周边",
  cuhk: "香港中文大学",
} as const;

export type RestaurantArea = keyof typeof RESTAURANT_AREAS;
export const DEFAULT_RESTAURANT_AREA: RestaurantArea = "cityu";

export function isRestaurantArea(value: unknown): value is RestaurantArea {
  return typeof value === "string" && Object.hasOwn(RESTAURANT_AREAS, value);
}
