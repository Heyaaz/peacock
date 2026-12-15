export const TRAFFIC_QUERY = "traffic";
export const TRAFFIC_CLASSES = ["test", "internal"] as const;
export type TrafficClass = (typeof TRAFFIC_CLASSES)[number];

export function parseTrafficClass(value: unknown): TrafficClass | undefined {
  return value === "test" || value === "internal" ? value : undefined;
}
