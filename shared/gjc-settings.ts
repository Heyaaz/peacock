export type GjcSettingValue = boolean | number;

export interface GjcSetting {
  key: string;
  type: "boolean" | "number";
  value: GjcSettingValue | null;
  description?: string;
}

export interface GjcSettingChange {
  key: string;
  value: GjcSettingValue;
}
