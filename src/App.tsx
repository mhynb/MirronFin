import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { useEffect } from "react";
import Sidebar from "./components/Sidebar";
import DashboardPage from "./pages/DashboardPage";
import TransactionsPage from "./pages/TransactionsPage";
import HoldingsPage from "./pages/HoldingsPage";
import ReviewPage from "./pages/ReviewPage";
import RetirementPage from "./pages/RetirementPage";
import EntryPage from "./pages/EntryPage";
import { autoSnapshot } from "./lib/backup";
import { resolvePendingBuys } from "./lib/pending";

export default function App() {
  // 启动时自动快照（每天最多一份，静默）。挂在根组件：不管落在哪个页面都保护数据。
  // 快照之后再看有没有「只记了金额、份额待确认」的申购——净值出来了就补上。
  useEffect(() => {
    void (async () => {
      await autoSnapshot();
      await resolvePendingBuys();
    })();
  }, []);

  return (
    <HashRouter>
      <div className="app">
        <Sidebar />
        <main className="main">
          <Routes>
            <Route path="/" element={<Navigate to="/dashboard" replace />} />
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/transactions" element={<TransactionsPage />} />
            <Route path="/holdings" element={<HoldingsPage />} />
            <Route path="/review" element={<ReviewPage />} />
            <Route path="/retirement" element={<RetirementPage />} />
            <Route path="/entry" element={<EntryPage />} />
          </Routes>
        </main>
      </div>
    </HashRouter>
  );
}
