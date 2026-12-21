import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import TransferChat from "../src/pages/TransferChat";

function TransferHarness() {
  const [mounted, setMounted] = useState(true);
  useEffect(() => {
    const toggle = () => setMounted((value) => !value);
    window.addEventListener("transfer-harness-toggle", toggle);
    return () => window.removeEventListener("transfer-harness-toggle", toggle);
  }, []);
  return (
    <div style={{ height: "100vh", minHeight: 0, background: "var(--ant-color-bg-container, #fff)" }}>
      {mounted && <TransferChat />}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TransferHarness />);
