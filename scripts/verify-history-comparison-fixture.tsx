import React from "react";
import { createRoot } from "react-dom/client";
import { ConfigProvider } from "antd";
import HistoryComparison from "../src/components/HistoryComparison";

type FixtureWindow = Window & {
  __historyComparisonInitial?: [string, string];
  __historyComparisonClosed?: number;
  __renderHistoryComparison?: (texts: [string, string]) => void;
};

const fixtureWindow = window as FixtureWindow;
const root = createRoot(document.getElementById("root")!);

fixtureWindow.__renderHistoryComparison = (texts: [string, string]) => {
  root.render(
    <ConfigProvider theme={{ cssVar: true, token: { colorPrimary: "#2563EB" } }}>
      <HistoryComparison
        texts={texts}
        onClose={() => {
          fixtureWindow.__historyComparisonClosed = (fixtureWindow.__historyComparisonClosed ?? 0) + 1;
        }}
      />
    </ConfigProvider>,
  );
};

if (fixtureWindow.__historyComparisonInitial) {
  fixtureWindow.__renderHistoryComparison(fixtureWindow.__historyComparisonInitial);
}
