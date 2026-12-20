import { type ComponentType } from "react";
import { NavLink } from "react-router-dom";
import {
  IconChart,
  IconFlag,
  IconFlow,
  IconHome,
  IconPie,
  IconPlus,
} from "./Icons";

/**
 * 导航分组（2026-12-19）。
 * 分组是「加结构」不是「换路径」：六个入口的顺序、路由、图标一个都没动，
 * 只是插了小标题把「记账 / 看结果 / 操作」三件事分开，
 * 让侧栏读起来有节奏而不是六个平级项。
 */
const NAV_GROUPS: {
  label: string;
  items: { to: string; label: string; Icon: ComponentType<{ size?: number }> }[];
}[] = [
  {
    label: "账本",
    items: [
      { to: "/dashboard", label: "首页", Icon: IconHome },
      { to: "/transactions", label: "收支", Icon: IconFlow },
      { to: "/holdings", label: "持仓", Icon: IconPie },
    ],
  },
  {
    label: "复盘",
    items: [
      { to: "/review", label: "复盘", Icon: IconChart },
      { to: "/retirement", label: "退休", Icon: IconFlag },
    ],
  },
  {
    label: "操作",
    items: [{ to: "/entry", label: "录入", Icon: IconPlus }],
  },
];

export default function Sidebar() {
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-name">MirrorFin</div>
        <div className="brand-sub">财务复盘</div>
      </div>
      <nav className="nav">
        {NAV_GROUPS.map((g) => (
          <div key={g.label}>
            <div className="nav-group-label">{g.label}</div>
            {g.items.map(({ to, label, Icon }) => (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) =>
                  isActive ? "nav-item active" : "nav-item"
                }
              >
                <Icon size={18} />
                {label}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>
      <div className="sidebar-foot">v0.1 · 阶段 1+2</div>
    </aside>
  );
}
