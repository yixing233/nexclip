import { useEffect, useState } from "react";
import { InputNumber } from "antd";
import {
  MAX_TOAST_SECONDS,
  MIN_TOAST_SECONDS,
  TOAST_DURATION_ITEMS,
  readToastDurations,
  subscribeToastDurations,
  updateToastDuration,
  type ToastDurationKind,
  type ToastDurationsMap,
} from "../utils/toastDurations";
import "./ToastDurations.css";

export default function ToastDurations() {
  const [durations, setDurations] = useState<ToastDurationsMap>(readToastDurations);

  useEffect(() => subscribeToastDurations(setDurations), []);

  const update = (kind: ToastDurationKind, value: number | null) => {
    if (value == null) return;
    setDurations(updateToastDuration(kind, value));
  };

  return (
    <div className="toast-duration-settings">
      <span className="toast-duration-title">卡片显示时长</span>
      <InputNumber
          className="toast-duration-input"
          size="small"
          min={MIN_TOAST_SECONDS}
          max={MAX_TOAST_SECONDS}
          precision={0}
          step={1}
          value={durations.url}
          addonAfter="秒"
          aria-label="卡片显示时长（秒）"
          onChange={(value) => update("url", value)}
      />
    </div>
  );
}
