/**
 * Optional traffic classification (`?traffic=test` or `?traffic=internal`) on relay WebSocket upgrades (#3463).
 * Normal end users send no `traffic` parameter, keeping their wire requests and anonymous relay counts unchanged.
 */
export const TRAFFIC_QUERY = "traffic";
export const TRAFFIC_CLASSES = ["test", "internal"] as const;
export type TrafficClass = (typeof TRAFFIC_CLASSES)[number];

export function parseTrafficClass(value: unknown): TrafficClass | undefined {
  return value === "test" || value === "internal" ? value : undefined;
}
